import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { indexLosses, indexZones, type Casualties } from "./battles.js";
import { armyCatalog, countUnit, mapCategory, newRoster, structureCatalog, type Roster } from "./army.js";
import { interpolate, shortSegment, trackerPoint, type Positions, type Segment } from "./positions.js";
import german from "../../../resources/sc2-de.json" with { type: "json" };
import ruSlang from "../../../resources/sc2-ru-slang.json" with { type: "json" };
import catalog from "../../../resources/sc2-unit-icons.json" with { type: "json" };
import type { Battle, Bounds, Category, Change, Economy, Location, Loss, ReplayData, ResourceLoss, Sample, TargetSample } from "../../shared/ipc/analysis.js";

export type Unit = Location & {
  tick: number;
  tag: number;
  pid: number;
  team: number;
  name: string;
  ready: boolean;
  category: Category;
  hallucination?: boolean;
  observed: number;
  source?: "sc2" | "estimate";
};
export type Frame = {
  units: Unit[];
  players: Map<number, Roster>;
  losses: Loss[];
  totals: number[];
  resources: (ResourceLoss | undefined)[];
  economy: Map<number, ReturnType<typeof incomeSamples>[number] | undefined>;
  casualties: Map<number, Casualties | undefined>;
};
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

const palette = ["#ff6771", "#51bcff", "#64e8aa", "#f7ba55", "#be92ff", "#f895d5", "#a9e36b", "#94a4f5"];
export function teamColor(team: number) {
  return palette[team] ?? "hsl(" + Math.round((team * 137.5) % 360) + " 75% 68%)";
}

export function shownName(name: string) {
  return name.replace(/^.*?<sp\s*\/>/i, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Preserve the tracker identifier for the icon and data model. Unit modes
// use distinct names in battle reports even when they share the same icon.
const modes = new Map([
  ["HellionTank", "Hellbat"], ["SiegeTankSieged", "Siege Tank (sieged)"],
  ["VikingAssault", "Viking (assault)"], ["VikingFighter", "Viking (fighter)"],
  ["LiberatorAG", "Liberator (ground)"], ["ThorAP", "Thor (high impact)"],
  ["WarpPrismPhasing", "Warp Prism (phasing)"], ["WidowMineBurrowed", "Widow Mine (burrowed)"],
]);

const deLabels = new Map(Object.entries(german).map(([id, term]) => [id.toUpperCase(), term]));
const ruLabels = new Map(Object.entries(ruSlang).map(([id, term]) => [id.toUpperCase(), term]));
export function unitLabel(name: string, locale: AppLanguage = "en") {
  if (locale !== "en") {
    const term = (locale === "ru" ? ruLabels : deLabels).get(name.toUpperCase());
    if (term) return term;
  }
  return modes.get(name) ?? name.replace(/^(Lurker(?:Den)?|SwarmHost(?:Burrowed)?|Locust)MP(?=$|Burrowed|Flying)/, "$1")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
}

export function profilePid(players: readonly { name: string; pid: number }[], profile?: string) {
  const identity = (value: string) => shownName(value).trim().replace(/^(?:<[^>]+>\s*)+/, "")
    .replace(/#\d+$/, "").trim().toLowerCase();
  const key = identity(profile ?? "");
  if (!key) return undefined;
  const matches = players.filter(p => identity(p.name) === key);
  return matches.length === 1 ? matches[0].pid : undefined;
}

export function isStale(unit: Unit, tick: number, freshTicks: number) {
  const movable = unit.category !== "building" || /Flying|Uprooted/.test(unit.name);
  return movable && tick - unit.observed > freshTicks;
}

export function upperBound<T extends {tick: number}>(list: readonly T[], tick: number) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].tick <= tick) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function worldBounds(data: ReplayData): Bounds {
  if (data.map_background.status === "ready") return data.map_background.bounds;
  const b = data.story.bounds;
  if (!b) return { min_x: 0, min_y: 0, max_x: 1, max_y: 1 };
  const border = Math.max(4, Math.max(b.max_x - b.min_x, b.max_y - b.min_y) * 0.045);
  return { min_x: b.min_x - border, min_y: b.min_y - border, max_x: b.max_x + border, max_y: b.max_y + border };
}

/** One north-up transform keeps terrain, sight ranges and unit markers aligned. */
export function viewport(bounds: Bounds, width: number, height: number, zoom: number, dx: number, dy: number) {
  const w = Math.max(bounds.max_x - bounds.min_x, 1), h = Math.max(bounds.max_y - bounds.min_y, 1);
  const scale = Math.max(0.01, Math.min((width - 16) / w, (height - 16) / h)) * zoom;
  const left = (width - w * scale) / 2 + dx;
  const top = (height - h * scale) / 2 + dy;
  const localX = (x: number) => (x - bounds.min_x) * scale;
  const localY = (y: number) => (bounds.max_y - y) * scale;
  function project(x: number, y: number) {
    return { x: left + localX(x), y: top + localY(y) };
  }
  return { left, top, width: w * scale, height: h * scale, scale, localX, localY, project };
}

// Choose a stable home for the controls at fit zoom. Keep it when zooming,
// panning, changing players or toggling vision so the map never shifts then.
export function mapControls(bounds: Bounds, width: number, height: number) {
  const full = viewport(bounds, width, height, 1, 0, 0);
  const compact = width <= 610;
  // In a short window keep the full height of the playing area when the
  // side margins fit both controls (three zoom buttons need 110px).
  const side = full.left >= (compact ? 145 : 190) && height >= (compact ? 112 : 130);
  const bar = compact ? 36 : 44;
  const inset = side || full.top >= bar + 6 ? 0 : bar;
  return { side, inset, centerY: (height + inset) / 2 };
}

const hidden = new Set(catalog.hidden);

type Entry = { tick: number; unit: Unit | null; to?: Segment };
type Track = Entry[];

// PlayerStats has no collected-to-date counter. Its income rate describes
// the interval just completed. Integrate with actual tracker timestamps, not
// a fixed sampling period. Duplicate end samples add zero, and missing rates
// stay unknown. Never project future income into a paused or abandoned game.
export function incomeSamples(rows: Economy[], hz: number) {
  let previous = 0;
  let minerals: number | null = 0, gas: number | null = 0;
  return rows.map(row => {
    const minutes = (row.tick - previous) / (60 * hz);
    previous = row.tick;
    if (minutes > 0) {
      minerals = minerals == null || row.mineral_rate == null ? null : minerals + minutes * row.mineral_rate;
      gas = gas == null || row.gas_rate == null ? null : gas + minutes * row.gas_rate;
    }
    return { ...row, collected: {
      minerals: minerals === null ? null : Math.round(minerals), gas: gas === null ? null : Math.round(gas),
    } };
  });
}

/** Make seeking in either direction deterministic. Unit tags include their recycle
 * counter. Type and owner changes retain the timestamp of the last real sample. */
export function indexReplay(data: ReplayData) {
  const hz = data.elapsed_gameloops / data.game_seconds;
  const tracks = new Map<number, Track>();
  const prices = armyCatalog(data);
  const buildingPrices = structureCatalog(data);
  const { history, reports } = indexLosses(data, buildingPrices);
  const zones = indexZones(data.battles, hz);
  const ordered: (Change | Sample | (TargetSample & { sequence: number }))[] = [
    ...data.story.events, ...data.story.movement.samples,
    ...(data.story.targets ?? []).map(point => ({ ...point, sequence: Number.MAX_SAFE_INTEGER })),
  ];
  ordered.sort((a, b) => a.tick - b.tick || a.sequence - b.sequence);
  for (const event of ordered) {
    if (!Number.isSafeInteger(event.tag)) continue;
    const track = tracks.get(event.tag) ?? [];
    const last = track.at(-1);
    const previous = last?.unit;
    let unit: Unit | null = null;
    if (!("kind" in event)) {
      if (!previous || ("owner_pid" in event && event.owner_pid !== previous.pid)) continue;
      const tracker = "can_connect" in event;
      const point = tracker ? trackerPoint(event, previous.name) : event;
      unit = { ...previous, tick: event.tick, x: point.x, y: point.y, observed: event.tick };
      if (!tracker || event.can_connect) last.to = shortSegment(previous, point, hz, tracker);
    } else if (event.kind === "upgrade") {
      continue;
    } else if (event.kind !== "death" && event.kind !== "retire" && event.owner_pid !== null && event.team !== null) {
      // A type/owner change can repeat a tracker point older than an observed command target.
      const known = Number.isFinite(event.x) && Number.isFinite(event.y)
        && (!previous || (event.position_tick ?? event.tick) > previous.observed);
      const point = known ? trackerPoint(event, event.unit) : previous;
      unit = { tick: event.tick, tag: event.tag, pid: event.owner_pid, team: event.team,
        category: mapCategory(event.unit, event.category ?? "unknown", event.hallucination), name: event.unit, ready: event.ready,
        hallucination: event.hallucination,
        x: point?.x ?? null, y: point?.y ?? null,
        observed: known ? event.position_tick ?? event.tick : previous?.observed ?? event.tick };
    }
    if (previous && "kind" in event && event.kind === "death" && event.owner_pid === previous.pid) {
      last.to = shortSegment(previous, trackerPoint(event, previous.name), hz, false);
    }
    track.push({ tick: event.tick, unit });
    tracks.set(event.tag, track);
  }
  // Index lifetimes, not frames. Long games do not allocate a snapshot per tick.
  const bucketSize = Math.max(60 * hz, data.elapsed_gameloops / 64);
  const buckets = Array.from({ length: Math.floor(data.elapsed_gameloops / bucketSize) + 1 }, () => [] as Track[]);
  for (const track of tracks.values()) {
    const last = track.at(-1)!;
    const end = last.unit ? data.elapsed_gameloops : last.tick;
    for (let b = Math.floor(track[0].tick / bucketSize); b <= Math.floor(end / bucketSize); b++) buckets[b].push(track);
  }
  const economy = data.players.map(p => ({
    pid: p.pid, samples: incomeSamples((data.economy ?? []).filter(e => e.pid === p.pid), hz),
    losses: history.get(p.pid)!,
  }));
  const byTeam = data.teams.map((_, team) => data.resource_timeline.filter(s => s.team === team));
  const losses = data.events.map(loss => trackerPoint(loss, loss.unit));
  const died = data.teams.map((_, team) => losses.filter(e => e.team === team));
  const labels = data.teams.map((_, team) => data.players.filter(p => p.team === team).map(p => shownName(p.name)).join(" + "));

  function frame(tick: number, positions?: Positions): Frame {
    const units: Unit[] = [];
    const players = new Map(data.players.map(p => [p.pid, newRoster()]));
    for (const entries of buckets[Math.floor(tick / bucketSize)] ?? []) {
      const entry = entries[upperBound(entries, tick) - 1];
      const unit = entry?.unit;
      if (!unit || hidden.has(unit.name)) continue;
      const owner = players.get(unit.pid);
      if (!owner) continue;
      units.push(positions?.locate(unit, tick) ?? interpolate(unit, entry.to, tick));
      countUnit(owner, unit, prices, buildingPrices);
    }
    return {
      units, players,
      casualties: new Map(economy.map(({ pid, losses }) => [pid, losses[upperBound(losses, tick) - 1]])),
      economy: new Map(economy.map(({ pid, samples }) => [pid, samples[upperBound(samples, tick) - 1]])),
      losses: losses.slice(upperBound(losses, tick - hz * 5), upperBound(losses, tick)),
      totals: died.map(items => upperBound(items, tick)),
      resources: byTeam.map(items => items[upperBound(items, tick) - 1]),
    };
  }
  return { data, frame, hz, labels, reports, zones, bounds: worldBounds(data) };
}
export type Replay = ReturnType<typeof indexReplay>;

export function teamBalance(frame: Frame, pids: number[]) {
  const values = pids.map(pid => frame.economy.get(pid));
  function sum(field: keyof Economy) {
    let result = 0;
    for (const sample of values) {
      const n = sample?.[field];
      if (n == null) return null;
      // Legacy cache entries may still have the raw total of all supply providers.
      result += field === "cap" ? Math.min(n, 200 * 4096) : n;
    }
    return result;
  }
  const supply = (n: number | null) => n === null ? null : n / 4096;
  return { minerals: sum("minerals"), gas: sum("gas"), mineralRate: sum("mineral_rate"), gasRate: sum("gas_rate"),
    used: supply(sum("used")), cap: supply(sum("cap")) };
}

/** Cumulative PlayerStats, never the current bank or a price estimate from unit deaths. */
export function resourceLosses(samples: Frame["resources"]) {
  const sum = (field: "minerals" | "gas") => {
    if (!samples.length) return null;
    let value = 0;
    for (const sample of samples) {
      const n = sample?.[field];
      if (n == null) return null;
      value += n;
    }
    return value;
  };
  const minerals = sum("minerals"), gas = sum("gas");
  return { minerals, gas, total: minerals == null || gas == null ? null : minerals + gas };
}

export function workerName(race?: string | null) {
  return race === "Protoss" ? "Probe" : race === "Zerg" ? "Drone" : "SCV";
}

/** Interval packing keeps simultaneous fights individually targetable. */
export function battleLanes(battles: Battle[], duration: number, pixels: number) {
  const ends: number[] = [];
  const min = Math.min(1, 14 / Math.max(1, pixels));
  const marks = battles.map(battle => {
    const width = Math.min(1, Math.max(min, (battle.end - battle.start) / duration));
    const left = Math.min(battle.start / duration, 1 - width);
    let lane = ends.findIndex(end => end <= left);
    if (lane < 0) lane = ends.length;
    ends[lane] = left + width + 2 / Math.max(1, pixels);
    return { battle, left, width, lane };
  });
  return { marks, lanes: Math.max(1, ends.length) };
}
