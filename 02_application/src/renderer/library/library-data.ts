import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { Opponent } from "../../domain/entities/opponent.js";
import { RACES, normalizeRace, type Race } from "../../domain/value-objects/race.js";
import type { MapMark, NoteEntry } from "../../shared/ipc/notebook.js";
import bank from "../../../resources/map-bank/catalog.json" with { type: "json" };

export function clean(text?: string) {
  return (text ?? "").trim().replace(/\s+/g, " ");
}
export const searchKey = (text?: string) => clean(text).normalize("NFC").toLowerCase();
export const mapKey = (title?: string) => searchKey(title).replace(/[’‘]/g, "'");
export { raceLabel } from "../i18n.js";

export type MapRecord = MapMark & {
  title: string; image?: string; matches: MatchHistoryItem[]; notes: NoteEntry[];
};

export type Score = { games: number; wins: number; losses: number; unknown: number; winRate: number | null };
export function score(items: readonly MatchHistoryItem[]): Score {
  let wins = 0, losses = 0;
  for (const { match } of items) {
    if (match.result === "win") wins++;
    else if (match.result === "loss") losses++;
  }
  const played = wins + losses;
  return { games: items.length, wins, losses, unknown: items.length - played,
    winRate: played ? Math.round(100 * wins / played) : null };
}

export function matchups(items: readonly MatchHistoryItem[]) {
  return RACES.map(race => ({
    race, ...score(items.filter(row => normalizeRace(row.match.opponentRace) === race)),
  })).filter(stat => stat.games || (stat.race !== "Unknown" && stat.race !== "Random"));
}

// A name is a directory key only. Terrain for actual replay analysis still
// uses the replay's map hash. Do not combine maps from different editions.
export function groupMaps(items: readonly MatchHistoryItem[], marks: readonly MapMark[], notes: readonly NoteEntry[]) {
  const groups = new Map<string, MapRecord>();
  function get(name?: string) {
    const title = clean(name);
    const id = mapKey(title);
    let entry = groups.get(id);
    if (!entry) {
      entry = { id, title, pinned: false, struck: false, matches: [], notes: [] };
      groups.set(id, entry);
    }
    return entry;
  }
  for (const row of bank.maps) {
    if (row.mode === "1v1") get(row.title).image = row.image_sha256;
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.match.id)) continue;
    seen.add(item.match.id);
    get(item.match.map).matches.push(item);
  }
  for (const note of notes) {
    if (note.content.kind === "map") get(note.content.title).notes.push(note);
  }
  for (const mark of marks) {
    const group = groups.get(mark.id);
    if (group) { group.pinned = mark.pinned; group.struck = mark.struck; }
  }
  for (const group of groups.values()) {
    group.matches.sort((a, b) => b.match.playedAt.localeCompare(a.match.playedAt));
    group.notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return [...groups.values()].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || Number(!a.id) - Number(!b.id) ||
    Number(a.struck) - Number(b.struck) || b.matches.length - a.matches.length ||
    (b.matches[0]?.match.playedAt ?? "").localeCompare(a.matches[0]?.match.playedAt ?? "") ||
    a.title.localeCompare(b.title));
}

export type PlayerNote = { race?: Race; index: number; text: string };
export function playerNotes(player: Opponent): PlayerNote[] {
  const notes: PlayerNote[] = [];
  function collect(list: readonly string[] | undefined, race?: Race) {
    list?.forEach((text, index) => {
      if (text.trim()) notes.push({ race, index, text });
    });
  }
  collect(player.notes);
  for (const race of RACES) {
    if (race !== "Unknown") collect(player.raceProfiles?.[race]?.notes, race);
  }
  return notes;
}

export function notedPlayers(players: readonly Opponent[], search: string) {
  const query = searchKey(search);
  return players.flatMap(player => {
    const notes = playerNotes(player);
    const fields = [player.nickname, player.revealedNickname, player.battleTag, ...(player.aliases ?? []), ...notes.map(n => n.text)];
    if (!notes.length || !fields.some(field => searchKey(field).includes(query))) return [];
    return [{ player, notes }];
  }).sort((a, b) => b.player.updatedAt.localeCompare(a.player.updatedAt));
}
