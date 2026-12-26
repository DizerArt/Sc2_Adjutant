import type { EntityId } from "../value-objects/entity-id.js";
import type { Race } from "../value-objects/race.js";

export type MatchResult = "win" | "loss" | "unknown";

export type Match = {
  readonly id: EntityId;
  readonly opponentId: EntityId;
  readonly playedAt: string;
  readonly map?: string;
  readonly playerRace: Race;
  readonly opponentRace: Race;
  readonly result: MatchResult;
  readonly mmrBefore?: number;
  readonly mmrAfter?: number;
  readonly durationSeconds?: number;
  readonly replayPath?: string;
  readonly replaySha256?: string;
  readonly replayGameId?: string;
  readonly opponentToon?: string;
  /** Name observed by the SC2 client before any external nickname enrichment. */
  readonly detectedOpponentName?: string;
  /** Optional opaque battlenet:: link key, distinct from the replay's three-part profile. */
  readonly liveOpponentKey?: string;
  readonly liveStartedAt?: string;
  readonly favorite: boolean;
  readonly notes: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
};

/** Only games before this encounter belong in the live announcement.
 * Use the persisted id, since polls, reconnects and late result samples may reuse it. */
export function previousMeetings(matches: readonly Match[], current: Match) {
  const prior = matches.filter(match => match.opponentId === current.opponentId && match.id !== current.id);
  return {
    encounters: prior.length,
    wins: prior.filter(match => match.result === "win").length,
    losses: prior.filter(match => match.result === "loss").length
  };
}

export type ReplayMetadata = {
  readonly replayPath: string;
  readonly replaySha256?: string;
  readonly replayGameId?: string;
  readonly playedAt?: string;
  readonly map?: string;
  readonly result?: MatchResult;
  readonly players?: readonly ReplayMetadataPlayer[];
  readonly durationSeconds?: number;
};

export type ReplayMetadataPlayer = {
  readonly name: string;
  readonly race: Race;
  readonly result?: MatchResult;
  readonly toon?: string;
};

export type CreateMatchInput = {
  readonly id: EntityId;
  readonly opponentId: EntityId;
  readonly playedAt: string;
  readonly map?: string;
  readonly playerRace: Race;
  readonly opponentRace: Race;
  readonly result?: MatchResult;
  readonly mmrBefore?: number;
  readonly mmrAfter?: number;
  readonly durationSeconds?: number;
  readonly replayPath?: string;
  readonly replaySha256?: string;
  readonly replayGameId?: string;
  readonly opponentToon?: string;
  /** Name observed by the SC2 client before any external nickname enrichment. */
  readonly detectedOpponentName?: string;
  /** Optional opaque battlenet:: link key, distinct from the replay's three-part profile. */
  readonly liveOpponentKey?: string;
  readonly liveStartedAt?: string;
  readonly favorite?: boolean;
  readonly notes?: readonly string[];
  readonly now?: string;
};

export function createMatch(input: CreateMatchInput): Match {
  const now = input.now ?? new Date().toISOString();

  return {
    id: input.id,
    opponentId: input.opponentId,
    playedAt: input.playedAt,
    map: normalizeOptionalString(input.map),
    playerRace: input.playerRace,
    opponentRace: input.opponentRace,
    result: input.result ?? "unknown",
    mmrBefore: input.mmrBefore,
    mmrAfter: input.mmrAfter,
    durationSeconds: normalizeOptionalNumber(input.durationSeconds),
    replayPath: normalizeOptionalString(input.replayPath),
    replaySha256: input.replaySha256,
    replayGameId: input.replayGameId,
    opponentToon: input.opponentToon,
    detectedOpponentName: input.detectedOpponentName,
    liveOpponentKey: input.liveOpponentKey,
    liveStartedAt: input.liveStartedAt,
    favorite: input.favorite ?? false,
    notes: input.notes ?? [],
    createdAt: now,
    updatedAt: now
  };
}

export function getMmrDelta(match: Match): number | null {
  if (typeof match.mmrBefore !== "number" || typeof match.mmrAfter !== "number") {
    return null;
  }

  return match.mmrAfter - match.mmrBefore;
}

export function attachReplayMetadata(
  match: Match,
  metadata: ReplayMetadata,
  now = new Date().toISOString()
): Match {
  return {
    ...match,
    playedAt: metadata.playedAt ?? match.playedAt,
    map: normalizeOptionalString(metadata.map) ?? match.map,
    result: metadata.result && metadata.result !== "unknown" ? metadata.result : match.result,
    durationSeconds: normalizeOptionalNumber(metadata.durationSeconds) ?? match.durationSeconds,
    replayPath: normalizeOptionalString(metadata.replayPath) ?? match.replayPath,
    replaySha256: metadata.replaySha256 ?? match.replaySha256,
    replayGameId: metadata.replayGameId ?? match.replayGameId,
    updatedAt: now
  };
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function normalizeOptionalNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
