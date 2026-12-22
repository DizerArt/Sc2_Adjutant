import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { Race } from "../../domain/value-objects/race.js";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import catalog from "../../../resources/sc2-style-tags.json" with { type: "json" };

type Label = Record<AppLanguage, string>;
type Strategy = Label & { aliases: string[]; axes: string; evidence?: Label };
const registry = new Map<string, Strategy>(Object.entries(catalog));
const aliases = new Map<string, string>();
function canonical(tag: string) {
  return tag.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}
for (const [id, info] of registry) {
  for (const label of [info.en, info.ru, info.de, ...info.aliases]) aliases.set(canonical(label), id);
}

// Never replace text written by the user. Match its meaning only for
// deduplication and scoring. Catalog-backed chips follow the UI/voice locale.
export function styleId(tag: string) {
  return tag.startsWith("@") ? registry.has(tag.slice(1)) ? tag.slice(1) : undefined : aliases.get(canonical(tag));
}
export function styleLabel(tag: string, locale: AppLanguage) {
  return tag.startsWith("@") ? registry.get(tag.slice(1))?.[locale] ?? tag : tag;
}
export function styleEvidence(id: string, locale: AppLanguage) {
  return registry.get(id)?.evidence?.[locale];
}
export function styleAxes(id: string) {
  return registry.get(id)?.axes;
}
export function taggedReplays(matches: readonly MatchHistoryItem[], opponentId: string, race: Race) {
  return matches.map(item => item.match).filter(m => m.opponentId === opponentId && m.opponentRace === race &&
    m.replayPath && (race === "Terran" || race === "Protoss" || race === "Zerg"))
    .sort((a, b) => b.playedAt.localeCompare(a.playedAt));
}
