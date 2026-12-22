import ranges from "../../../resources/sc2-vision.json" with { type: "json" };
import type { Battle, Location, Loss } from "../../shared/ipc/analysis.js";
import type { Positions } from "./positions.js";
import { isStale, type Frame, type Replay, type Unit, type viewport } from "./replay.js";

// Shared SC2 multiplayer catalog built from local UnitData.xml (CUnit/Sight,
// Detector behaviours and cloaking flags). Construction and unknown types use
// conservative estimates. The tracker doesn't give us per-player visibility,
// height occlusion, active scans, power or temporary cloaking.
const sight = new Map(Object.entries(ranges.sight));
const detection = new Map(Object.entries(ranges.detection));
const concealed = new Set(ranges.concealed);
const cellSize = Math.max(...sight.values(), ...detection.values(), ...Object.values(ranges.fallback), ranges.construction);
export type SightSource = { x: number; y: number; radius: number; detector: number };

// Independent of zoom, clipping, grouping and layers. Hiding workers
// must not change their vision. A stale position cannot light the terrain.
function sightSources(units: readonly Unit[], team: number | "all", tick: number, freshTicks: number) {
  const sources: SightSource[] = [];
  for (const unit of units) {
    const { x, y } = unit;
    if ((team !== "all" && unit.team !== team) || x === null || y === null || isStale(unit, tick, freshTicks)) continue;
    const radius = !unit.ready
      ? unit.category === "building" ? ranges.construction : 0
      : sight.get(unit.name) ?? ranges.fallback[unit.category];
    if (!radius) continue;
    const source = { x, y, radius, detector: unit.ready && !unit.hallucination ? detection.get(unit.name) ?? 0 : 0 };
    sources.push(source);
  }
  return sources;
}

export function teamVision(units: readonly Unit[], team: number, tick: number, freshTicks: number) {
  const sources = sightSources(units, team, tick, freshTicks);
  const cells = new Map<number, SightSource[]>();
  for (const source of sources) {
    const { x, y } = source;
    const key = Math.floor(x / cellSize) + Math.floor(y / cellSize) * 65536;
    const list = cells.get(key);
    if (list) list.push(source);
    else cells.set(key, [source]);
  }
  function contains({ x, y }: Location, type?: string) {
    if (x === null || y === null) return false;
    const needsDetection = type !== undefined && concealed.has(type);
    const key = Math.floor(x / cellSize) + Math.floor(y / cellSize) * 65536;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const neighbours = cells.get(key + dx + dy * 65536);
      if (!neighbours) continue;
      for (const src of neighbours) {
        const radius = needsDetection ? src.detector : src.radius;
        if (radius && (src.x - x) ** 2 + (src.y - y) ** 2 <= radius * radius) return true;
      }
    }
    return false;
  }
  return { contains, sources };
}

// This filter is deliberately confined to the map. The scoreboard, reports
// and timeline always describe the whole match. Rebuild when positions arrive.
export function mapVision(replay: Replay, team: number | "all", positions?: Positions) {
  const fresh = replay.data.story.movement.fresh_ticks;
  const seenDeaths = new WeakMap<Loss, boolean>();
  return (frame: Frame, tick: number, zones: Battle[] = []) => {
    // The observer sees every side. Only the terrain outside the union of
    // their sight ranges is dark. Keep all markers, even last-known ones.
    if (team === "all") return { frame, zones, sources: sightSources(frame.units, team, tick, fresh) };
    const { contains, sources } = teamVision(frame.units, team, tick, fresh);
    const units = frame.units.filter(u => u.team === team || (!isStale(u, tick, fresh) && contains(u, u.name)));
    // Arriving later cannot reveal an earlier kill. Each tick of deaths
    // shares one historical frame, even when a whole army dies at once.
    let at = tick;
    let check = contains;
    const losses = frame.losses.filter(loss => {
      if (loss.team === team) return true;
      if (!contains(loss, loss.unit)) return false;
      const known = seenDeaths.get(loss);
      if (known !== undefined) return known;
      if (loss.tick !== at) {
        at = loss.tick;
        check = teamVision(replay.frame(at, positions).units, team, at, fresh).contains;
      }
      const seen = check(loss, loss.unit);
      seenDeaths.set(loss, seen);
      return seen;
    });
    // Check each simultaneous zone independently. A visible fight must not
    // illuminate another fight behind the selected player's fog.
    const tags = new Set(losses.map(loss => loss.tag));
    const visible = zones.filter(zone => {
      if (!contains(zone)) return false;
      if (zone.losses.length) return zone.losses.some(i => tags.has(replay.data.events[i]?.tag));
      const { x, y } = zone;
      return x !== null && y !== null && units.some(u => u.team !== team && u.x !== null && u.y !== null
        && Math.hypot(u.x - x, u.y - y) <= 8);
    });
    return { frame: { ...frame, units, losses }, zones: visible, sources };
  };
}

function fogSurface() {
  const mask = document.createElement("canvas").getContext("2d");
  const brush = document.createElement("canvas").getContext("2d");
  if (!mask || !brush) return null;
  brush.canvas.width = brush.canvas.height = 128;
  const gradient = brush.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, "#000");
  gradient.addColorStop(.85, "#000");
  gradient.addColorStop(.93, "rgba(0,0,0,.5)");
  gradient.addColorStop(1, "rgba(0,0,0,0)");
  brush.fillStyle = gradient;
  brush.fillRect(0, 0, 128, 128);
  return { mask, brush: brush.canvas, previous: undefined as readonly SightSource[] | undefined };
}

const surfaces = new WeakMap<CanvasRenderingContext2D, ReturnType<typeof fogSurface>>();

// Called inside the same clipped terrain transform as the grid. Compose the
// union on a small, reusable surface so a large zoom never allocates a huge
// canvas, and cutting holes cannot erase an underlying tracker-only grid.
export function drawFog(ctx: CanvasRenderingContext2D, camera: ReturnType<typeof viewport>, sources: readonly SightSource[]) {
  if (!surfaces.has(ctx)) surfaces.set(ctx, fogSurface());
  const surface = surfaces.get(ctx);
  if (!surface) return;
  const { mask, brush } = surface;
  const pixels = Math.min(4 / camera.scale, 768 / Math.max(camera.width, camera.height));
  const width = Math.max(1, Math.round(camera.width * pixels));
  const height = Math.max(1, Math.round(camera.height * pixels));
  if (surface.previous !== sources || mask.canvas.width !== width || mask.canvas.height !== height) {
    if (mask.canvas.width !== width) mask.canvas.width = width;
    if (mask.canvas.height !== height) mask.canvas.height = height;
    mask.globalCompositeOperation = "copy";
    mask.fillStyle = "rgba(1, 6, 16, .79)";
    mask.fillRect(0, 0, width, height);
    mask.globalCompositeOperation = "destination-out";
    const sx = width / camera.width, sy = height / camera.height;
    for (const source of sources) {
      const r = source.radius * camera.scale / .93;
      mask.drawImage(brush, (camera.localX(source.x) - r) * sx, (camera.localY(source.y) - r) * sy,
        r * sx * 2, r * sy * 2);
    }
    surface.previous = sources;
  }
  ctx.drawImage(mask.canvas, 0, 0, camera.width, camera.height);
}
