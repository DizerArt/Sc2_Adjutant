import type { Match, ReplayMetadata, ReplayMetadataPlayer } from "../../domain/entities/match.js";
import { createOpponent, enrichOpponentFromCandidate } from "../../domain/entities/opponent.js";
import type { MatchRepository } from "../../domain/repositories/match-repository.js";
import type { EnrichmentCandidateRepository } from "../../domain/repositories/enrichment-candidate-repository.js";
import type { OpponentRepository } from "../../domain/repositories/opponent-repository.js";
import { profileOpponentId, toonFromProfileId, validToon } from "../../domain/value-objects/sc2-profile.js";

function pathKey(path?: string) {
  return path?.trim().replace(/\\/g, "/").toLowerCase();
}

/** A copied replay is still the same game. A reused filename may be a new game. */
export function linkedReplay(matches: readonly Match[], replay: ReplayMetadata) {
  const key = pathKey(replay.replayPath);
  const fingerprinted = Boolean(replay.replaySha256 || replay.replayGameId);
  // A legacy row can be backfilled only if its end time and duration
  // agree. The user can overwrite a replay on exactly the same map.
  if (key) {
    const legacy = matches.find(m => {
      if (pathKey(m.replayPath) !== key || (fingerprinted && (m.replaySha256 || m.replayGameId))) return false;
      const delta = Math.abs(Date.parse(m.playedAt) - Date.parse(replay.playedAt ?? ""));
      if (Number.isFinite(delta) && delta > 1500) {
        // Partially linked legacy rows can still carry the time of the
        // live poll. The player was in this game at that instant.
        return m.result === "unknown" && !m.durationSeconds && Boolean(replay.durationSeconds)
          && (!m.map || m.map === replay.map) && Number.isFinite(replayDistance(m, replay));
      }
      if (m.durationSeconds && replay.durationSeconds && Math.abs(m.durationSeconds - replay.durationSeconds) > 1) return false;
      return !m.map || !replay.map || m.map === replay.map || delta <= 1500;
    });
    if (legacy) return legacy;
  }
  return matches.find(m => sameRecording(m, replay));
}

function sameRecording(m: Match, replay: Pick<Match, "replaySha256" | "replayGameId">) {
  return Boolean((replay.replaySha256 && m.replaySha256 === replay.replaySha256) ||
    (replay.replayGameId && m.replayGameId === replay.replayGameId));
}

/** Rescanning a legacy snapshot can prove two existing rows were the same game.
 * Only consolidate after the local player, replay identity and opponent agree.
 * Keep the original history id and annotations from both copies. */
export async function combineReplayCopies(repository: MatchRepository, current: Match) {
  if (!current.replayPath || (!current.replaySha256 && !current.replayGameId)) return;
  const matches = await repository.findAll();
  const copies = matches.filter(m => m.id !== current.id && m.opponentId === current.opponentId &&
    (!current.opponentToon || !m.opponentToon || current.opponentToon === m.opponentToon) &&
    sameRecording(m, current));
  if (!copies.length) return;
  const group = [current, ...copies].sort((a,b) => a.createdAt.localeCompare(b.createdAt));
  const ids = new Set(group.map(m => m.id));
  const original = group[0];
  const merged: Match = {
    ...current,
    id: original.id,
    createdAt: original.createdAt,
    liveStartedAt: group.find(m => m.liveStartedAt)?.liveStartedAt,
    detectedOpponentName: group.find(m => m.detectedOpponentName)?.detectedOpponentName,
    liveOpponentKey: group.find(m => m.liveOpponentKey)?.liveOpponentKey,
    mmrBefore: group.find(m => m.mmrBefore !== undefined)?.mmrBefore,
    mmrAfter: group.find(m => m.mmrAfter !== undefined)?.mmrAfter,
    favorite: group.some(m => m.favorite),
    notes: [...new Set(group.flatMap(m => m.notes ?? []))]
  };
  // The domain adapter commits the complete in-memory snapshot atomically.
  await repository.clear();
  for (const match of matches) {
    if (match.id === original.id) await repository.save(merged);
    else if (!ids.has(match.id)) await repository.save(match);
  }
}

/** SC2 records the end of the game in the replay. The live client gives
 * us the estimated start. Do not attach an old replay to the newest game. */
export function replayDistance(match: Match, replay: ReplayMetadata) {
  const end = Date.parse(replay.playedAt ?? "");
  const start = Date.parse(match.liveStartedAt ?? match.playedAt);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return Infinity;
  const seconds = (end - start) / 1000;
  // A replay which ended before the current session is from another
  // game. Allow clock rounding only. Legacy detections have no start clock.
  if (seconds < (match.liveStartedAt ? -1 : -15)) return Infinity;
  if (replay.durationSeconds !== undefined && replay.durationSeconds > 0) {
    const distance = Math.abs(seconds - replay.durationSeconds);
    // Allow loading screens, pauses and clock differences. Older rows
    // without an anchor may start late, when monitoring first saw them.
    if (distance <= 90 || (!match.liveStartedAt && seconds >= 0 && seconds <= replay.durationSeconds + 90)) {
      return distance;
    }
    return Infinity;
  }
  return seconds <= 3600 ? Math.abs(seconds) : Infinity;
}

/** The replay wins over enrichment. Tag the provisional card for lossless
 * merging, but never transfer the notes of a different verified profile. */
export async function bindReplayProfile(
  repository: OpponentRepository,
  match: Match,
  player: ReplayMetadataPlayer,
  now: string,
  { canonical = false, candidates }: { canonical?: boolean; candidates?: EnrichmentCandidateRepository } = {}
): Promise<Match> {
  const toon = validToon(player.toon);
  if (!toon) return match;
  const source = await repository.findById(match.opponentId);
  if (!source) return match;
  const previous = toonFromProfileId(source.id) ?? validToon(source.profileToon);
  const targetId = profileOpponentId(toon);
  const same = !previous || previous === toon;
  if (same && source.profileToon !== toon) await repository.save({ ...source, profileToon: toon });
  const target = await repository.findById(targetId);
  if (same && !canonical && !target) return { ...match, opponentToon: toon };
  if (!target) {
    let template = same ? source : createOpponent({
      id: targetId, nickname: player.name, race: player.race, now
    });
    if (!same && candidates) {
      // A legacy BattleTag merge may have kept both selected Pulse snapshots.
      // Only transfer one if its original candidate id proves the exact realm.
      const saved = await candidates.findByOpponentId(source.id);
      const selected = saved.filter(c => c.selected && toonFromProfileId(c.id) === toon && c.race === player.race);
      if (selected.length === 1) {
        const snapshot = selected[0];
        template = enrichOpponentFromCandidate(template, snapshot, now, player.race);
        await candidates.replaceForOpponent(source.id, saved.filter(c => c.id !== snapshot.id));
        await candidates.replaceForOpponent(targetId, [{ ...snapshot, opponentId: targetId }]);
      }
    }
    await repository.save({ ...template, id: targetId, profileToon: toon });
  }
  return { ...match, opponentId: targetId, opponentToon: toon };
}
