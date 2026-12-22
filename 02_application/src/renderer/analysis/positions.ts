import type { ProductionOrder } from "../../shared/ipc/analysis.js";
import type { Unit } from "./replay.js";

// POS2 is little-endian. Store two words per retained point (loop and
// packed x/y) instead of allocating millions of objects. A normal delta
// occupies three bytes on the wire. See motion/tracks.rs for the encoder.
const unavailable = 0xffffffff;
const scale = 128;
export function decodePositions(bytes: ArrayBuffer, duration: number) {
  function invalid(): never { throw new Error("position_cache"); }
  if (bytes.byteLength < 16 || bytes.byteLength > 64 * 1024 * 1024) invalid();
  const data = new DataView(bytes);
  const number = (i: number) => data.getUint32(i, true);
  if (number(0) !== 0x32534f50 || number(4) !== duration) invalid(); // POS2
  const frames = number(8), count = number(12);
  if (!frames || frames > duration + 1 || !count || count > 100_000) invalid();
  const lastTick = frames - 1;
  const tracks = new Map<number, Uint32Array>();
  let cursor = 16, points = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 8 > data.byteLength) invalid();
    const tag = number(cursor), length = number(cursor + 4);
    cursor += 8;
    points += length;
    if (!length || length > frames || tracks.has(tag) || points > 16 * 1024 * 1024 ||
        cursor + 6 + length * 3 > data.byteLength) invalid();
    const samples = new Uint32Array(length * 2);
    let last = -1, xy = unavailable;
    for (let j = 0; j < samples.length; j += 2) {
      if (cursor + 3 > data.byteLength) invalid();
      const elapsed = data.getUint8(cursor++);
      let tick: number, next: number;
      if (elapsed) {
        if (xy === unavailable) invalid();
        tick = last + elapsed;
        const x = (xy & 65535) + data.getInt8(cursor++);
        const y = (xy >>> 16) + data.getInt8(cursor++);
        if (x < 0 || y < 0 || x >= 65535 || y >= 65535) invalid();
        next = (x | (y << 16)) >>> 0;
      } else {
        if (cursor + 8 > data.byteLength) invalid();
        tick = number(cursor);
        next = number(cursor + 4);
        cursor += 8;
        if (((next & 65535) === 65535) !== ((next >>> 16) === 65535)) invalid();
      }
      if (tick <= last || tick > lastTick || (xy !== unavailable && tick - last > 1 && xy !== next)) invalid();
      samples[j] = last = tick;
      samples[j + 1] = xy = next;
    }
    tracks.set(tag, samples);
  }
  // Original POS2 caches end after the last path. New captures can also
  // contain a bounded, independently validated production timeline.
  let production: ProductionOrder[] | undefined;
  if (cursor !== data.byteLength) {
    if (cursor + 8 > data.byteLength || number(cursor) !== 0x3144524f) invalid(); // ORD1
    const size = number(cursor + 4);
    if (size > 4 * 1024 * 1024 || cursor + 8 + size !== data.byteLength) invalid();
    const raw = new Uint8Array(bytes, cursor + 8, size);
    let orders: unknown;
    try { orders = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(raw)); }
    catch { invalid(); }
    if (!Array.isArray(orders) || orders.length > 20000) invalid();
    for (const order of orders) {
      if (!order || !Number.isInteger(order.pid) || order.pid<1 || order.pid>32 ||
          !["unit","building","upgrade"].includes(order.kind) || typeof order.name !== "string" ||
          !/^[a-zA-Z0-9_]{1,96}$/.test(order.name) || typeof order.queued !== "boolean" ||
          ![1,2].includes(order.count) || !Number.isInteger(order.start) || !Number.isInteger(order.end) ||
          order.start < 0 || order.end <= order.start || order.end > frames) invalid();
      const samples = order.samples;
      if (samples === undefined) continue;
      if (!Array.isArray(samples) || samples.length % 2 !== 0) invalid();
      for (let i=0; i<samples.length; i+=2) {
        if (!Number.isInteger(samples[i]) || samples[i] < order.start || samples[i] >= order.end ||
            (i>0 && samples[i]<=samples[i-2]) || !Number.isInteger(samples[i+1]) ||
            samples[i+1]<0 || samples[i+1]>1000) invalid();
      }
    }
    if (orders.length > 0) production = orders;
  }

  function locate(unit: Unit, tick: number): Unit | undefined {
    const samples = tracks.get(unit.tag);
    if (!samples || tick < samples[0] || (tick > lastTick && unit.observed > lastTick)) return;
    let lo = 0, hi = samples.length;
    while (lo < hi) {
      const mid = lo + ((hi - lo) >>> 2) * 2;
      if (samples[mid] <= tick) lo = mid + 2;
      else hi = mid;
    }
    const a = samples[lo - 2], xy = samples[lo - 1];
    // Passengers still count towards the roster. Hide them from the map.
    if (xy === unavailable) return { ...unit, x: null, y: null, observed: a, source: "sc2" };
    let x = (xy & 65535) / scale, y = (xy >>> 16) / scale;
    let observed = a;
    if (lo < samples.length && a < tick) {
      const next = samples[lo + 1];
      if (next === xy) {
        // Only interior points of a stationary run have been omitted.
        observed = Math.floor(tick);
      } else if (next !== unavailable) {
        // Consecutive loops only. Smooth sub-frame motion, never a blink.
        const dx = (next & 65535) / scale - x, dy = (next >>> 16) / scale - y;
        if (dx * dx + dy * dy <= .9 ** 2) {
          x += dx * (tick - a);
          y += dy * (tick - a);
        }
      }
    }
    return { ...unit, x, y, observed, source: "sc2" };
  }
  return { locate, frames, count, lastTick, production };
}
export type Positions = ReturnType<typeof decodePositions>;

// Tracker coordinates are quantized to a cell. In local replays the centre
// is a better estimate than the lower corner. Buildings on a 2×2 footprint
// are already centred on integer coordinates. Keep raw SC2 and command
// target coordinates untouched, even if they happen to be integers.
export const twoCellBuilding = /Depot|Reactor|TechLab|MissileTurret|Pylon|PhotonCannon|ShieldBattery|DarkShrine|Spire|SpineCrawler|SporeCrawler/;
export function trackerPoint<T extends {x: number | null; y: number | null}>(point: T, name: string): T {
  if (point.x === null || point.y === null || !Number.isInteger(point.x) || !Number.isInteger(point.y)
    || (twoCellBuilding.test(name) && !name.endsWith("Uprooted"))) return point;
  return { ...point, x: point.x + .5, y: point.y + .5 };
}

// Sparse replay observations are only useful as short local segments.
// Morphing, changing owner, loading, blinking and long silences break a path.
export type Segment = { tick: number; x: number; y: number };
export function shortSegment(unit: Unit, end: { tick: number; x: number | null; y: number | null },
  hz: number, tracker: boolean) : Segment | undefined {
  if (!unit.ready || unit.observed !== unit.tick || unit.x === null || unit.y === null ||
      end.x === null || end.y === null || (unit.category === "building" && !/Flying|Uprooted/.test(unit.name)) ||
      /Sieged|Burrowed|Phasing|Cocoon|^Egg$|^LiberatorAG$/.test(unit.name)) return;
  const seconds = (end.tick - unit.tick) / hz;
  if (seconds <= 0 || seconds > (tracker ? 11 : 4)) return;
  const d = Math.hypot(end.x - unit.x, end.y - unit.y);
  if (d === 0 || d > Math.min(16, 1.5 + 9 * seconds)) return;
  return { x: end.x, y: end.y, tick: end.tick };
}

export function interpolate(unit: Unit, to: Segment | undefined, tick: number): Unit {
  if (!to || tick <= unit.tick || tick > to.tick || unit.x === null || unit.y === null) return unit;
  const t = (tick - unit.tick) / (to.tick - unit.tick);
  return { ...unit, x: unit.x + (to.x - unit.x) * t, y: unit.y + (to.y - unit.y) * t, source: "estimate" };
}
