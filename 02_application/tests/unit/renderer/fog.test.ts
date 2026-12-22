import { afterEach, describe, expect, it, vi } from "vitest";
import { drawFog, mapVision, teamVision } from "../../../src/renderer/analysis/fog.js";
import { indexReplay, mapControls, viewport, type Unit } from "../../../src/renderer/analysis/replay.js";
import { decodePositions } from "../../../src/renderer/analysis/positions.js";
import { groupUnits, markerAt } from "../../../src/renderer/analysis/map-painter.js";
import type { Change, ReplayData } from "../../../src/shared/ipc/analysis.js";
import { positionStream } from "./position-fixture.js";

const marine: Unit = {
  tick: 0, tag: 1, pid: 3, team: 0, name: "Marine", category: "army",
  x: 14, y: 14, ready: true, observed: 0,
};
const spawn = (tag: number, x: number, owner = 3, unit = "SCV"): Change => ({
  tick: 0, sequence: tag, kind: "spawn", unit, tag, owner_pid: owner, team: owner === 9 ? 1 : 0,
  category: unit === "SCV" ? "worker" : "building", ready: true, position_tick: 0, x, y: 14,
});
function fixture(): ReplayData {
  return {
    id: "x", map: "Test", elapsed_gameloops: 100, game_seconds: 10,
    players: [3, 5, 9].map(pid => ({ pid, team: pid === 9 ? 1 : 0, name: "Player " + pid, color: null })),
    teams: [{ label: "A" }, { label: "B" }], events: [], resource_timeline: [], economy: [], battles: [],
    story: {
      bounds: { min_x: 0, max_x: 80, min_y: 0, max_y: 80 }, deposits: [], targets: [],
      events: [spawn(1, 14), spawn(2, 34, 5), spawn(3, 40, 9, "Barracks"), spawn(4, 69, 9, "Barracks")],
      movement: { status: "available", fresh_ticks: 24, samples: [] },
    },
    map_background: { status: "unavailable" },
  };
}
const xy = (x: number) => ((14 * 128 << 16) | (x * 128)) >>> 0;
const positions = decodePositions(positionStream(1, [
  0, xy(14), 19, xy(14), 20, xy(69), 21, 0xffffffff, 25, xy(69), 100, xy(69),
], 100), 100);

describe("approximate map vision", () => {
  it("uses world distances across cell boundaries and requires detection for hidden types", () => {
    const seen = teamVision([marine], 0, 0, 24);
    expect(seen.contains({ x: 23, y: 14 })).toBe(true);
    expect(seen.contains({ x: 23.001, y: 14 })).toBe(false);
    expect(seen.contains({ x: 21, y: 21 })).toBe(false);
    expect(seen.contains({ x: 14, y: 14 }, "DarkTemplar")).toBe(false);
    const detector = teamVision([{ ...marine, name: "ObserverSiegeMode" }], 0, 0, 24);
    expect(detector.contains({ x: -1, y: 14 }, "LurkerMPBurrowed")).toBe(true);
    expect(detector.contains({ x: -1.01, y: 14 }, "LurkerMPBurrowed")).toBe(false);
    expect(detector.contains({ x: null, y: 14 })).toBe(false);
  });

  it("counts a fresh hallucination as a scout without detector abilities", () => {
    const scout: Unit = { ...marine, name: "Phoenix", category: "other", hallucination: true };
    const seen = teamVision([scout], 0, 0, 24);
    expect(seen.contains({ x: 20, y: 14 })).toBe(true);
    expect(teamVision([scout], 1, 0, 24).sources).toHaveLength(0);
    expect(teamVision([scout], 0, 25, 24).sources).toHaveLength(0);
    const copy = teamVision([{ ...scout, name: "Observer" }], 0, 0, 24);
    expect(copy.contains({ x: 14, y: 14 }, "DarkTemplar")).toBe(false);
  });

  it("ignores stale mobile positions, unfinished troops, missing coordinates and non-scouting effects", () => {
    const turret: Unit = { ...marine, category: "building", name: "MissileTurret" };
    const seen = teamVision([marine, { ...turret, name: "BarracksFlying" }, { ...turret, x: null },
      { ...marine, ready: false, observed: 30 }, { ...marine, name: "KD8Charge", observed: 30 }], 0, 30, 24);
    expect(seen.sources).toEqual([]);
    const building = teamVision([{ ...turret, ready: false }], 0, 30, 24);
    expect(building.contains({ x: 16, y: 14 })).toBe(true);
    expect(building.contains({ x: 16, y: 14 }, "Observer")).toBe(false);
    expect(building.contains({ x: 19, y: 14 })).toBe(false);
    expect(teamVision([turret], 0, 30, 24).contains({ x: 19, y: 14 }, "Observer")).toBe(true);
  });

  it("shares allied vision and filters markers before grouping without changing rosters or unit layers", () => {
    const replay = indexReplay(fixture());
    const whole = replay.frame(0);
    const view = mapVision(replay, 0)(whole, 0);
    expect(view.frame.units.map(u => u.tag)).toEqual([1, 2, 3]);
    expect(view.frame.players.get(9)?.building).toBe(2);
    expect(whole.units.length).toBe(4);
    expect(mapVision(replay, 1)(whole, 0).frame.units.map(u => u.tag)).toEqual([2, 3, 4]);
    expect(mapVision(replay, 1)(replay.frame(25), 25).frame.units.map(u => u.tag)).toEqual([3, 4]);
    const camera = viewport(replay.bounds, 600, 500, 1, 0, 0);
    const layers = { worker: false, army: true, building: true, losses: true, other: true };
    const markers = groupUnits({ replay, camera, tick: 0, width: 600, height: 500, frame: view.frame, layers });
    expect(markers.flatMap(marker => marker.units.map(u => u.tag))).toEqual([3]);
  });

  it("lights the union of all players' sight while preserving both armies, losses and the selected fight", () => {
    const data = fixture();
    data.events.push({ tick: 2, owner_pid: 3, team: 0, unit: "Marine", tag: 83, killer_pid: 9, x: 65, y: 29 });
    const fight = { id: 1, start: 2, end: 2, losses: [0], x: 65, y: 29 };
    const replay = indexReplay(data);
    const view = mapVision(replay, "all", positions);
    const whole = replay.frame(2, positions);
    const result = view(whole, 2, [fight]);
    expect(result.frame).toBe(whole);
    expect(result.zones).toEqual([fight]);
    expect(result.sources).toEqual([0, 1].flatMap(team => teamVision(whole.units, team, 2, 24).sources));
    expect(result.sources).toHaveLength(4);
    // Stale units retain their faded silhouettes. Loaded passengers give no sight.
    expect(view(replay.frame(21, positions), 21).sources).toHaveLength(3);
    expect(view(replay.frame(25, positions), 25).sources).toHaveLength(3);
    expect(view(replay.frame(2, positions), 2).sources).toHaveLength(4);
  });

  it("recalculates from precise positions on the same tick, excludes cargo and seeks in either direction", () => {
    const replay = indexReplay(fixture());
    const view = mapVision(replay, 0, positions);
    const tags = (tick: number) => view(replay.frame(tick, positions), tick).frame.units.map(u => u.tag);
    expect(mapVision(replay, 0)(replay.frame(20), 20).frame.units.map(u => u.tag)).toEqual([1, 2, 3]);
    expect(tags(20)).toEqual([1, 2, 3, 4]);
    expect(tags(21)).toEqual([1, 2, 3]);
    expect(tags(85)).toEqual([1, 2, 4]);
    expect(tags(19)).toEqual([1, 2, 3]);
    expect(tags(20)).toEqual([1, 2, 3, 4]);
  });

  it("keeps an undetected enemy out of a hover stack and drops the contact as the detector dies", () => {
    const data = fixture();
    const dt: Change = { ...spawn(8, 14, 9, "DarkTemplar"), category: "army" };
    const raven: Change = { ...spawn(9, 20, 5, "Raven"), category: "army", tick: 8, position_tick: 8 };
    data.story.events.push(dt, raven, { ...raven, sequence: 10, tick: 20, kind: "death" });
    const replay = indexReplay(data);
    const view = mapVision(replay, 0);
    const camera = viewport(replay.bounds, 800, 700, 1, 0, 0);
    const layers = { worker: true, army: true, building: true, losses: true, other: true };
    function hover(tick: number) {
      const { frame } = view(replay.frame(tick), tick);
      const markers = groupUnits({ replay, camera, tick, width: 800, height: 700, frame, layers });
      expect(markerAt(markers, camera.project(69.5, 14.5))).toBeNull();
      return markerAt(markers, camera.project(14.5, 14.5))?.units.map(u => u.tag);
    }
    expect(hover(5)).toEqual([1]);
    expect(hover(10)).toEqual([1, 8]);
    expect(hover(20)).toEqual([1]);
    expect(hover(5)).toEqual([1]);
  });

  it("cannot reveal a hidden kill by arriving afterwards or focusing a simultaneous fight", () => {
    const data = fixture();
    const casualty = { tick: 19, owner_pid: 9, team: 1, unit: "Marine", tag: 83, killer_pid: 5, x: 67, y: 14 };
    data.events.push(casualty, { ...casualty, tag: 84, x: 37 }, { ...casualty, tag: 85, x: 36, unit: "DarkTemplar" });
    const battle = { id: 1, start: 19, end: 19, losses: [0], x: 67, y: 14 };
    const replay = indexReplay(data);
    const view = mapVision(replay, 0, positions);
    const at = (tick: number) => view(replay.frame(tick, positions), tick, [battle]);
    expect(at(20).zones).toEqual([]);
    expect(at(19).frame.losses.map(e => e.tag)).toEqual([84]);
    expect(at(20).frame.losses.map(e => e.tag)).toEqual([84]);
    expect(at(21).frame.totals).toEqual([0, 3]);
    const seen = { ...battle, id: 2, losses: [1], x: 37 };
    expect(view(replay.frame(20, positions), 20, [battle, seen]).zones).toEqual([seen]);
  });
});

afterEach(() => vi.unstubAllGlobals());
it("projects the same small fog mask through terrain transforms and reuses it on zoom and pan", () => {
  const mask = { canvas: { width: 0, height: 0 }, drawImage: vi.fn(), fillRect: vi.fn() };
  const brush = { canvas: {}, createRadialGradient: () => ({ addColorStop: vi.fn() }), fillRect: vi.fn() };
  const contexts = [mask, brush];
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => contexts.shift() }) });
  const ctx = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const bounds = { min_x: 4, min_y: -6, max_x: 124, max_y: 114 };
  const { sources } = teamVision([marine], 0, 0, 24);
  for (const zoom of [1, 16]) {
    const camera = viewport(bounds, 2400, 1300, zoom, 70, 212);
    drawFog(ctx, camera, sources);
    expect(ctx.drawImage).toHaveBeenLastCalledWith(mask.canvas, 0, 0, camera.width, camera.height);
  }
  expect(mask.drawImage).toHaveBeenCalledTimes(1);
  const [, x, y, w, h] = mask.drawImage.mock.calls[0];
  expect(x + w / 2).toBeCloseTo((14 - 4) * 4);
  expect(y + h / 2).toBeCloseTo((114 - 14) * 4);
  expect(mask.canvas).toEqual({ width: 480, height: 480 });
});

describe("vision controls at fit zoom", () => {
  const bounds = { min_x: 24, min_y: 24, max_x: 160, max_y: 156 };
  it.each([[495, 119], [493, 144], [510, 286], [1250, 805], [770, 540], [890, 1020], [2010, 660]])(
    "leaves the top spawn visible at %d × %d in the top-down view", (w, h) => {
      const { inset, side, centerY } = mapControls(bounds, w, h);
      const camera = viewport(bounds, w, h - inset, 1, 0, inset);
      if (side) expect(camera.left).toBeGreaterThanOrEqual(w <= 610 ? 145 : 190);
      else expect(camera.top).toBeGreaterThanOrEqual(w <= 610 ? 40 : 49);
      expect(camera.left + camera.width).toBeLessThanOrEqual(w);
      expect(camera.top + camera.height).toBeLessThanOrEqual(h);
      expect(camera.top + camera.height / 2).toBeCloseTo(centerY);
    },
  );
});
