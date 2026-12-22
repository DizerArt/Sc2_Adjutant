import type { Battle } from "../../shared/ipc/analysis.js";
import { isStale, teamColor, type Frame, type Replay, type Unit, type viewport } from "./replay.js";

import { diameter, silhouette } from "./map-sprites.js";
import { drawFog, type SightSource } from "./fog.js";

export type Layers = { army: boolean; building: boolean; worker: boolean; other: boolean; losses: boolean };
export type Marker = { x: number; y: number; units: Unit[] };
type Sprite = Marker & { radius: number; old: boolean; depth: number };
type Camera = ReturnType<typeof viewport>;
type Paint = {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  camera: Camera;
  replay: Replay;
  frame: Frame;
  tick: number;
  layers: Layers;
  portraits: ReadonlyMap<string, HTMLImageElement>;
  terrain: boolean;
  zones?: Battle[];
  fog?: readonly SightSource[];
};

// Only the sprites actually painted are eligible for hover, including at a
// point where a visible ally and an undetected enemy overlap.
export function markerAt(sprites: readonly Sprite[], pointer: { x: number; y: number }): Marker | null {
  const units: Unit[] = [];
  for (const sprite of sprites) {
    const distance = (sprite.x - pointer.x) ** 2 + (sprite.y - pointer.y) ** 2;
    if (distance < Math.max(10, sprite.radius + 2) ** 2) {
      for (const unit of sprite.units) units.push(unit);
    }
  }
  return units.length ? { ...pointer, units } : null;
}

// Screen-space aggregation naturally separates units on zoom. Keep different
// types, owners and construction states distinct even at the exact same point.
export function groupUnits({ frame, camera, width, height, layers, tick, replay }:
  Pick<Paint, "frame" | "camera" | "width" | "height" | "layers" | "tick" | "replay">) {
  const groups = new Map<string, Map<number, Sprite[]>>();
  const sprites: Sprite[] = [];
  const detail = camera.scale >= 15;
  const coincident = new Map<string, Sprite>();
  const proximity = Math.min(1, (15 - camera.scale) / 9);
  for (const unit of frame.units) {
    if (unit.x === null || unit.y === null || !layers[unit.category === "unknown" ? "other" : unit.category]) continue;
    const { x, y } = camera.project(unit.x, unit.y);
    const radius = diameter(unit, camera.scale) / 2;
    if (x < -radius - 6 || x > width + radius + 6 || y < -radius - 6 || y > height + radius + 6) continue;
    const old = isStale(unit, tick, replay.data.story.movement.fresh_ticks);
    const key = unit.pid + "/" + unit.name + "/" + unit.ready + "/" + old + "/" + !!unit.hallucination;
    // At detail scale only collapse true duplicates. Never shift individual
    // units or make them snap to a screen-space grid while they move.
    if (detail) {
      const exact = key + "/" + unit.x + "/" + unit.y;
      const duplicate = coincident.get(exact);
      if (duplicate) duplicate.units.push(unit);
      else {
        const sprite = { x, y, radius, old, depth: depth(unit, old), units: [unit] };
        sprites.push(sprite);
        coincident.set(exact, sprite);
      }
      continue;
    }
    const same = groups.get(key) ?? new Map<number, Sprite[]>();
    const gap = Math.max(.02, Math.min(12, radius * 1.65) * proximity);
    const gx = Math.floor(x / gap), gy = Math.floor(y / gap);
    let group: Sprite | undefined;
    let closest = gap * gap;
    for (let i = gx - 1; i <= gx + 1; i++) for (let j = gy - 1; j <= gy + 1; j++) {
      const nearby = same.get(i + j * 65536);
      if (!nearby) continue;
      for (const g of nearby) {
        const d = (g.x - x) ** 2 + (g.y - y) ** 2;
        if (d < closest) {
          group = g;
          closest = d;
        }
      }
    }
    if (group) {
      group.units.push(unit);
      group.x += (x - group.x) / group.units.length;
      group.y += (y - group.y) / group.units.length;
    } else {
      const sprite = { x, y, radius, old, depth: depth(unit, old), units: [unit] };
      const cell = gx + gy * 65536;
      if (!same.has(cell)) same.set(cell, []);
      same.get(cell)!.push(sprite);
      groups.set(key, same);
      sprites.push(sprite);
    }
  }

  return sprites;
}

function icon(ctx: CanvasRenderingContext2D, marker: Sprite, image?: HTMLImageElement) {
  const unit = marker.units[0];
  const color = teamColor(unit.team);
  const { old, radius: r, x, y } = marker;
  ctx.globalAlpha = unit.hallucination ? (old ? .42 : .73) : old ? .58 : unit.ready ? 1 : .72;
  if (image) {
    const sprite = silhouette(image, color, 2 * r);
    const extent = r * sprite.extent;
    ctx.drawImage(sprite.canvas, x - extent, y - extent, 2 * extent, 2 * extent);
  } else {
    // Unknown custom units still have a team-coloured label.
    const short = unit.name.replace(/[^A-Z0-9]/g, "").slice(0, 2) || unit.name.slice(0, 2);
    ctx.font = "bold " + Math.max(9, Math.floor(r)) + "px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "#03070c";
    ctx.lineWidth = 3;
    ctx.fillStyle = color;
    ctx.strokeText(short || "?", x, y, r * 2);
    ctx.fillText(short || "?", x, y, r * 2);
  }
  ctx.globalAlpha = 1;
  if (unit.hallucination) {
    // Violet diamond, separate from the count badge and the gold build bar.
    const d = Math.max(4, Math.min(7, r * .55)), px = x - r * .64, py = y + r * .54;
    ctx.beginPath();
    ctx.moveTo(px, py - d);
    ctx.lineTo(px + d * .8, py);
    ctx.lineTo(px, py + d);
    ctx.lineTo(px - d * .8, py);
    ctx.closePath();
    ctx.fillStyle = "#6128a6";
    ctx.fill();
    ctx.strokeStyle = "#120822";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = "#edc6ff";
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
  if (!unit.ready) {
    const half = Math.max(3, r * .42);
    ctx.fillStyle = "#171207";
    ctx.fillRect(x - half - 1, y + r - 2, half * 2 + 2, 4);
    ctx.fillStyle = "#ffcf63";
    ctx.fillRect(x - half, y + r - 1, half * 2, 2);
  }
}

function badge(ctx: CanvasRenderingContext2D, marker: Sprite) {
  const count = marker.units.length;
  // The hover card always has the exact stack count, even on tiny maps.
  if (count < 2 || (count < 4 && marker.radius < 6.5)) return;
  const x = marker.x + marker.radius * .8, y = marker.y - marker.radius * .75;
  const w = 6 + String(count).length * 6;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - 6, w, 12, 4);
  ctx.fillStyle = "#030c17";
  ctx.fill();
  ctx.strokeStyle = teamColor(marker.units[0].team);
  ctx.stroke();
  ctx.fillStyle = "#fff";
  ctx.fillText(String(count), x, y);
}

function backdrop({ctx, camera: c, terrain, replay, fog}: Paint) {
  ctx.save();
  ctx.beginPath();
  ctx.translate(c.left, c.top);
  ctx.rect(0, 0, c.width, c.height);
  ctx.clip();
  if (!terrain) {
    ctx.fillStyle = "#0a1926";
    ctx.fillRect(0, 0, c.width, c.height);
    for (const point of replay.data.story.deposits) {
      ctx.fillStyle = point.kind === "gas" ? "#438e71" : "#29658c";
      ctx.beginPath();
      ctx.arc(c.localX(point.x + (point.kind === "gas" ? .5 : 0)), c.localY(point.y + .5), point.kind === "gas" ? 3 : 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.strokeStyle = terrain ? "rgba(151,215,255,.065)" : "rgba(114,193,248,.15)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 16; i++) {
    const x = i * c.width / 16;
    const y = i * c.height / 16;
    ctx.moveTo(x, 0); ctx.lineTo(x, c.height);
    ctx.moveTo(0, y); ctx.lineTo(c.width, y);
  }
  ctx.stroke();
  if (fog) drawFog(ctx, c, fog);
  ctx.strokeStyle = "rgba(120,214,255,.42)";
  ctx.strokeRect(0.5, 0.5, c.width - 1, c.height - 1);
  ctx.restore();
}

function highlight({ ctx, camera: c, frame, tick, replay, zones = [], layers, height }: Paint) {
  ctx.save();
  const labels: { x: number; y: number; text: string; color: string }[] = [];
  for (const zone of zones) {
    if (zone.x === null || zone.y === null) continue;
    const { x, y } = c.project(zone.x, zone.y);
    const color = replay.zones.color.get(zone)!;
    const radius = Math.max(13, Math.min(90, 8 * c.scale));
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.globalAlpha = zone.losses.length ? .14 : .07;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#040a15ac";
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.setLineDash(zone.losses.length ? [6, 3] : [2, 4]);
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.setLineDash([]);
    const top = y - radius - 5, bottom = y + radius + 14;
    const crowded = labels.some(label => Math.abs(label.x - x) < 34 && Math.abs(label.y - top) < 15);
    const below = (crowded || top < 14) && bottom < height;
    labels.push({ x, y: below ? bottom : top, text: "#" + zone.id, color });
  }
  if (layers.losses) for (const loss of frame.losses) {
    if (loss.x === null || loss.y === null) continue;
    const { x, y } = c.project(loss.x, loss.y);
    const progress = (tick - loss.tick) / replay.hz / 5;
    const r = 5 - 2 * progress;
    ctx.globalAlpha = 1 - progress * 0.8;
    ctx.beginPath();
    ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
    ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
    ctx.strokeStyle = "#160811"; ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = teamColor(loss.team); ctx.lineWidth = 2.2;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.font = "bold 12px 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#020a12";
  for (const { x, y, color, text } of labels) {
    ctx.fillStyle = color;
    ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  }
  ctx.restore();
}

const flying = /Flying|Banshee|Battlecruiser|VikingFighter|Medivac|Raven|Liberator|Phoenix|VoidRay|Oracle|Carrier|Observer|WarpPrism|Mothership|Tempest|Overlord|Overseer|Mutalisk|Corruptor|BroodLord|Viper/;
function depth(unit: Unit, old: boolean) {
  if (flying.test(unit.name)) return 3;
  return unit.category === "building" ? 0 : old ? 1 : 2;
}

export function paint(p: Paint) {
  const { ctx, width, height, portraits } = p;
  ctx.clearRect(0, 0, width, height);
  backdrop(p);
  const markers = groupUnits(p);
  // Structures underneath ground units, then air. Sort within a layer back to
  // front instead of pushing overlapping units away from their actual position.
  markers.sort((a,b) => a.depth - b.depth || a.y - b.y);
  ctx.save();
  ctx.imageSmoothingQuality = "high";
  for (const marker of markers) icon(ctx, marker, portraits.get(marker.units[0].name));
  ctx.font = "bold 10px 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 1;
  for (const marker of markers) badge(ctx, marker);
  ctx.restore();
  highlight(p);
  return markers;
}
