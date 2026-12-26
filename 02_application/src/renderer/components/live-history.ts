import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { MonitoringStatus } from "../../shared/ipc/contracts.js";

/** Only hide the unfinished row owned by the active session. Completed matches,
 * including instant rematches, stay in the historical stats. */
export function activeHistoryRow(items: readonly MatchHistoryItem[], monitoring: MonitoringStatus | null) {
  const session = monitoring?.currentSession;
  if (!session?.active || session.mode !== "ranked-1v1" || !monitoring?.lastSavedMatchId ||
      session.players.some(p => p.result === "Victory" || p.result === "Defeat")) return undefined;
  const row = items.find(({ match }) => match.id === monitoring.lastSavedMatchId &&
    match.result === "unknown" && !match.replayPath);
  // Compose clears the saved id on every session transition. Older clients
  // can keep the previous game's id while the next player is being resolved.
  if (!row?.opponent || (session.id && monitoring.lastSavedAt)) return row;
  const normalize = (name: string) => name.replace(/^(?:<[^>]+>\s*)+/, "").replace(/#\d+$/, "").trim().toLowerCase();
  const names = [row.opponent.nickname, ...row.opponent.aliases].map(normalize);
  return session.players.some(p => !p.isUser && names.includes(normalize(p.name))) ? row : undefined;
}
