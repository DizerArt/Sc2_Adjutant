import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import timing from "../../../resources/sc2-build-times.json" with { type: "json" };
import catalog from "../../../resources/sc2-build-catalog.json" with { type: "json" };
import type { BuildRace, BuildStep } from "../../shared/ipc/notebook.js";
import { unitLabel } from "../analysis/replay.js";
import { isResearch, researchLabel } from "../analysis/roster-data.js";
import { searchKey } from "./library-data.js";

export const buildRaces: BuildRace[] = ["Terran", "Protoss", "Zerg"];
export const buildKinds = ["unit", "building", "upgrade"] as const;
export type BuildKind = typeof buildKinds[number];
export const limitSeconds = 7200;
export const limitSteps = 4096;
export const axisInset = 28;
export const laneHeight = 56;
export const maxAmount = 200;

// SC2 reports training and research in game loops. A plan uses the same
// rounded Faster clock as the replay and optional per-order elapsed times.
const loops = new Map(Object.entries(timing.loops));
const kinds = new Map<string,BuildKind>();
for (const race of buildRaces) {
  for (const kind of buildKinds) for (const item of catalog[race][kind]) kinds.set(item, kind);
}
export const itemKind = (item: string) => kinds.get(item);

export function baseDuration(item: string) {
  return Math.round((loops.get(item) ?? 0) / timing.loopsPerSecond);
}

export const stepDuration = (step: BuildStep) => step.duration ?? baseDuration(step.item);
export const readyAt = (step: BuildStep) => step.second + stepDuration(step);

export function itemLabel(id: string, locale: AppLanguage) {
  if (id === "action") return uiText(locale, "action");
  return isResearch(id) ? researchLabel(id, locale) : unitLabel(id, locale);
}

export function palette(race: BuildRace, kind: BuildKind, search: string) {
  const sources = catalog[race];
  const query = searchKey(search);
  return query ? buildKinds.flatMap(k => sources[k]).filter(item =>
    [item, itemLabel(item, "ru"), itemLabel(item, "en"), itemLabel(item, "de")].some(name => searchKey(name).includes(query))
  ) : sources[kind];
}

export function parseSeconds(value: string) {
  const match = value.trim().match(/^(?:(\d{1,3}):([0-5]?\d)|(\d{1,4}))$/);
  if (!match) return;
  const seconds = match[3] !== undefined ? Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
  return seconds <= limitSeconds ? seconds : undefined;
}

export function toSecond(px: number, ppm: number) {
  return Math.min(limitSeconds, Math.max(0, Math.round((px - axisInset) * 60 / ppm)));
}

export const toPixel = (second: number, ppm: number) => axisInset + second * ppm / 60;

/** Cover both the visible width and at least one minute past the last step. */
export function timelineLength(width: number, ppm: number, until: number, last: number) {
  const visibleMinutes = Math.ceil((width - 2 * axisInset) / ppm);
  const plannedMinutes = Math.ceil(last / 60) + 1;
  // An order may start at the final editable second and complete later.
  const ceiling = Math.max(limitSeconds, 60 * Math.ceil(last / 60));
  return Math.min(ceiling, Math.max(until, 60 * visibleMinutes, 60 * plannedMinutes));
}

export function arrange(steps: readonly BuildStep[], ppm: number) {
  const rightEdges: number[] = [];
  let last = 0;
  const sorted = steps.map((step, index) => ({ step, index })).sort((a,b) => a.step.second - b.step.second);
  const items = sorted.map(({ step, index }) => {
    const x = toPixel(step.second, ppm);
    let lane = rightEdges.findIndex(right => right <= x);
    if (lane < 0) lane = rightEdges.length;
    const end = readyAt(step);
    const width = (end - step.second) * ppm / 60;
    // Keep the entire timed bar clear, including the next icon's left half.
    rightEdges[lane] = x + Math.max(43, width + 24);
    last = Math.max(last, end);
    return { step, index, x, lane, width, end };
  });
  return { items, lanes: Math.max(2, rightEdges.length), last };
}
