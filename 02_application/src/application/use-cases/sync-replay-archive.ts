import { createEnrichmentCandidateSnapshot } from "../../domain/entities/enrichment-candidate-snapshot.js";
import {
  attachReplayMetadata,
  createMatch,
  type Match,
  type MatchResult,
  type ReplayMetadata,
  type ReplayMetadataPlayer
} from "../../domain/entities/match.js";
import {
  createOpponent,
  recordOpponentMatch,
  updateOpponentMatchResult,
  type Opponent
} from "../../domain/entities/opponent.js";
import type { OpponentSearchQuery } from "../../domain/ports/opponent-data-source-port.js";
import type { ReplayFileScannerPort } from "../../domain/ports/replay-file-scanner-port.js";
import type { ReplayFile, ReplayMetadataReaderPort } from "../../domain/ports/replay-metadata-reader-port.js";
import type { EnrichmentCandidateRepository } from "../../domain/repositories/enrichment-candidate-repository.js";
import type { MatchRepository } from "../../domain/repositories/match-repository.js";
import type { OpponentRepository } from "../../domain/repositories/opponent-repository.js";
import { isBarcodeNickname } from "../../domain/value-objects/barcode.js";
import { normalizeBattleTagKey } from "../../domain/value-objects/battle-tag.js";
import { createStableEntityId } from "../../domain/value-objects/entity-id.js";
import type { Race } from "../../domain/value-objects/race.js";
import type { OpponentEnrichmentService } from "../services/opponent-enrichment-service.js";
import { bindReplayProfile, combineReplayCopies, linkedReplay, replayDistance } from "../services/replay-identity.js";
import { replayProfileUrl, validToon } from "../../domain/value-objects/sc2-profile.js";
import { MergeDuplicateOpponents } from "./merge-duplicate-opponents.js";
import { RebuildOpponentStats } from "./rebuild-opponent-stats.js";

export type ReplaySyncMode = "full" | "partial";

export type SyncReplayArchiveInput = {
  readonly directory: string;
  readonly userName: string;
  readonly mode: ReplaySyncMode;
  readonly limit?: number;
  readonly region?: OpponentSearchQuery["region"];
};

export type SyncReplayArchiveResult = {
  readonly scannedCount: number;
  readonly inspectedCount: number;
  readonly processedCount: number;
  readonly importedCount: number;
  readonly linkedCount: number;
  readonly skippedExistingCount: number;
  readonly skippedUnsupportedCount: number;
  readonly failedCount: number;
};

export type SyncReplayArchiveDependencies = {
  readonly replayFileScanner: ReplayFileScannerPort;
  readonly replayMetadataReader: ReplayMetadataReaderPort;
  readonly matchRepository: MatchRepository;
  readonly opponentRepository: OpponentRepository;
  readonly enrichmentService?: OpponentEnrichmentService;
  readonly enrichmentCandidateRepository?: EnrichmentCandidateRepository;
  readonly onBatchProcessed?: (result: SyncReplayArchiveResult) => Promise<void>;
  readonly batchSize?: number;
  readonly clock?: () => string;
};

type ReplayMatchPlayers = {
  readonly user: ReplayMetadataPlayer;
  readonly opponent: ReplayMetadataPlayer;
};

type DuplicateMatch = {
  readonly match: Match;
  readonly alreadyLinked: boolean;
};

export class SyncReplayArchive {
  private readonly clock: () => string;

  constructor(private readonly dependencies: SyncReplayArchiveDependencies) {
    this.clock = dependencies.clock ?? (() => new Date().toISOString());
  }

  async execute(input: SyncReplayArchiveInput): Promise<SyncReplayArchiveResult> {
    const directory = input.directory.trim();
    const userName = input.userName.trim();

    if (!directory) {
      throw new Error("Replay directory is not configured.");
    }

    if (!userName) {
      throw new Error("SC2 name is not configured.");
    }

    const files = await this.dependencies.replayFileScanner.scan(directory);
    const replayFiles = sortNewestFirst(files);
    const selectedFiles = input.mode === "partial"
      ? replayFiles.slice(0, normalizeLimit(input.limit))
      : replayFiles;
    const result: MutableSyncReplayArchiveResult = {
      scannedCount: replayFiles.length,
      inspectedCount: selectedFiles.length,
      processedCount: 0,
      importedCount: 0,
      linkedCount: 0,
      skippedExistingCount: 0,
      skippedUnsupportedCount: 0,
      failedCount: 0
    };

    let processedCount = 0;
    const batchSize = normalizeBatchSize(this.dependencies.batchSize);
    await this.dependencies.onBatchProcessed?.(result);

    for (const file of selectedFiles) {
      try {
        await this.importReplay(file, userName, input.region, result);
      } catch {
        result.failedCount += 1;
      }

      processedCount += 1;
      result.processedCount = processedCount;
      if (this.dependencies.onBatchProcessed && processedCount % batchSize === 0) {
        await this.dependencies.onBatchProcessed(result);
      }
    }

    await new MergeDuplicateOpponents({
      opponentRepository: this.dependencies.opponentRepository,
      matchRepository: this.dependencies.matchRepository,
      enrichmentCandidateRepository: this.dependencies.enrichmentCandidateRepository,
      clock: this.clock
    }).execute();
    await new RebuildOpponentStats({
      opponentRepository: this.dependencies.opponentRepository,
      matchRepository: this.dependencies.matchRepository,
      clock: this.clock
    }).execute();

    return result;
  }

  private async importReplay(
    file: ReplayFile,
    userName: string,
    region: OpponentSearchQuery["region"] | undefined,
    result: MutableSyncReplayArchiveResult
  ): Promise<void> {
    const metadata = await this.dependencies.replayMetadataReader.readMetadata(file);
    const players = replayMatchPlayers(metadata, userName);

    if (!players) {
      result.skippedUnsupportedCount += 1;
      return;
    }

    const duplicate = await this.findDuplicateMatch(metadata, players);
    if (duplicate?.alreadyLinked) {
      await this.reconcileAlreadyLinkedReplayMatch(duplicate.match, metadata, players, region, userName);
      result.skippedExistingCount += 1;
      return;
    }

    if (duplicate) {
      await this.linkExistingMatch(duplicate.match, metadata, players, region, userName);
      result.linkedCount += 1;
      return;
    }

    await this.createMatchFromReplay(metadata, file, players, region, userName);
    result.importedCount += 1;
  }

  private async findDuplicateMatch(
    metadata: ReplayMetadata,
    players: ReplayMatchPlayers
  ): Promise<DuplicateMatch | null> {
    const [matches, opponents] = await Promise.all([
      this.dependencies.matchRepository.findAll(),
      this.dependencies.opponentRepository.findAll()
    ]);
    const existing = linkedReplay(matches, metadata);
    if (existing) return { match: existing, alreadyLinked: true };

    const opponentsById = new Map(opponents.map((opponent) => [opponent.id, opponent]));
    const pending = matches
      .filter(match => !match.replayPath && isLikelySameReplaylessMatch(match, metadata, players, opponentsById.get(match.opponentId)))
      .sort((a, b) => replayDistance(a, metadata) - replayDistance(b, metadata));
    if (pending.length > 1 && replayDistance(pending[0], metadata) === replayDistance(pending[1], metadata)) return null;
    return pending.length ? { match: pending[0], alreadyLinked: false } : null;
  }

  private async linkExistingMatch(
    match: Match,
    metadata: ReplayMetadata,
    players: ReplayMatchPlayers,
    region: OpponentSearchQuery["region"] | undefined,
    userName: string
  ): Promise<void> {
    const effectiveMetadata = {
      ...metadata,
      result: metadata.result && metadata.result !== "unknown" ? metadata.result : resultFromUserPlayer(players.user)
    };
    const now = this.clock();
    const raceRepairedMatch = repairMatchRacesFromReplay(match, players, now);
    const updatedMatch = await bindReplayProfile(this.dependencies.opponentRepository,
      attachReplayMetadata(raceRepairedMatch, effectiveMetadata, now), players.opponent, now, { canonical: true, candidates: this.dependencies.enrichmentCandidateRepository });
    await this.dependencies.matchRepository.save(updatedMatch);

    const opponent = await this.dependencies.opponentRepository.findById(updatedMatch.opponentId);
    if (!opponent) {
      return;
    }

    const statsOpponent = mergeReplayOpponentSample(
      updateOpponentMatchResult(opponent, match.result, updatedMatch.result),
      players.opponent,
      now
    );
    await this.enrichOpponent(statsOpponent, players.opponent, region, [userName, players.user.name], updatedMatch.opponentRace);
  }

  private async createMatchFromReplay(
    metadata: ReplayMetadata,
    file: ReplayFile,
    players: ReplayMatchPlayers,
    region: OpponentSearchQuery["region"] | undefined,
    userName: string
  ): Promise<void> {
    const now = this.clock();
    const playedAt = metadata.playedAt ?? file.modifiedAt ?? now;
    const opponent = await this.findOrCreateOpponent(players.opponent, playedAt, now);
    const match = createMatch({
      id: createStableEntityId("match", metadata.replayGameId ?? metadata.replaySha256 ?? metadata.replayPath),
      replayGameId: metadata.replayGameId,
      replaySha256: metadata.replaySha256,
      opponentToon: validToon(players.opponent.toon),
      opponentId: opponent.id,
      playedAt,
      map: metadata.map,
      playerRace: players.user.race,
      opponentRace: players.opponent.race,
      result: metadata.result && metadata.result !== "unknown" ? metadata.result : resultFromUserPlayer(players.user),
      durationSeconds: metadata.durationSeconds,
      replayPath: metadata.replayPath,
      now
    });
    const updatedOpponent = recordOpponentMatch(opponent, match.result, match.playedAt);

    await this.dependencies.opponentRepository.save(updatedOpponent);
    await this.dependencies.matchRepository.save(match);
    await this.enrichOpponent(updatedOpponent, players.opponent, region, [userName, players.user.name], match.opponentRace);
  }

  private async findOrCreateOpponent(
    replayOpponent: ReplayMetadataPlayer,
    playedAt: string,
    now: string
  ): Promise<Opponent> {
    const opponentId = buildOpponentId(replayOpponent, playedAt);
    const byId = await this.dependencies.opponentRepository.findById(opponentId);
    if (byId && !shouldAvoidNicknameOnlyStableOpponent(replayOpponent, byId)) {
      return mergeReplayOpponentSample(byId, replayOpponent, now);
    }
    const createOpponentId = byId
      ? createStableEntityId("opponent", `${replayOpponent.name}-${playedAt}`)
      : opponentId;

    if (replayProfileQuery(replayOpponent)) {
      return createOpponent({
        id: createOpponentId,
        nickname: replayOpponent.name,
        race: replayOpponent.race,
        now
      });
    }

    if (!isBarcodeNickname(replayOpponent.name)) {
      const normalizedReplayName = normalizePlayerIdentityName(replayOpponent.name);
      const existing = (await this.dependencies.opponentRepository.findAll()).find((opponent) =>
        !hasStableOpponentIdentity(opponent) &&
        opponentMatchesPlayerIdentity(opponent, normalizedReplayName)
      );
      if (existing) {
        return mergeReplayOpponentSample(existing, replayOpponent, now);
      }
    }

    return createOpponent({
      id: createOpponentId,
      nickname: replayOpponent.name,
      race: replayOpponent.race,
      now
    });
  }

  private async enrichOpponent(
    opponent: Opponent,
    replayOpponent: ReplayMetadataPlayer,
    region: OpponentSearchQuery["region"] | undefined,
    excludedNicknames: readonly string[],
    targetRace: Race
  ): Promise<void> {
    if (!this.dependencies.enrichmentService) {
      await this.dependencies.opponentRepository.save(opponent);
      return;
    }

    const profileLink = replayProfileQuery(replayOpponent);
    const enrichment = await this.dependencies.enrichmentService.enrich(opponent, {
      nickname: replayOpponent.name,
      profileLink,
      race: targetRace,
      region,
      excludedNicknames
    });
    const capturedAt = this.clock();
    const snapshots = enrichment.candidates.map((candidate) =>
      createEnrichmentCandidateSnapshot(
        opponent.id,
        candidate,
        enrichment.bestCandidate === candidate,
        capturedAt
      )
    );

    await this.dependencies.opponentRepository.save(enrichment.opponent);
    if (snapshots.length) {
      await this.dependencies.enrichmentCandidateRepository?.replaceForOpponent(opponent.id, snapshots);
    }
  }

  private async reconcileAlreadyLinkedReplayMatch(
    match: Match,
    metadata: ReplayMetadata,
    players: ReplayMatchPlayers,
    region: OpponentSearchQuery["region"] | undefined,
    userName: string
  ): Promise<void> {
    const now = this.clock();
    const repaired = repairMatchRacesFromReplay(match, players, now);
    const raceRepairedMatch = attachReplayMetadata(repaired, {
      ...metadata,
      result: resultFromUserPlayer(players.user)
    }, now);
    const profileLink = replayProfileQuery(players.opponent);
    if (!profileLink) {
      const existingOpponent = await this.dependencies.opponentRepository.findById(match.opponentId);
      if (existingOpponent && shouldDetachNicknameOnlyReplay(match, existingOpponent, players.opponent)) {
        const detachedOpponent = await this.findOrCreateNicknameOnlyOpponent(players.opponent, match.playedAt, now);
        await this.dependencies.opponentRepository.save(detachedOpponent);
        await this.dependencies.matchRepository.save({
          ...raceRepairedMatch,
          opponentId: detachedOpponent.id,
          updatedAt: now
        });
        return;
      }

      if (raceRepairedMatch !== match) {
        await this.dependencies.matchRepository.save(raceRepairedMatch);
        await combineReplayCopies(this.dependencies.matchRepository, raceRepairedMatch);
        if (existingOpponent) {
          await this.dependencies.opponentRepository.save(
            mergeReplayOpponentSample(existingOpponent, players.opponent, now)
          );
        }
      }
      return;
    }

    const bound = await bindReplayProfile(this.dependencies.opponentRepository, raceRepairedMatch, players.opponent, now, { canonical: true, candidates: this.dependencies.enrichmentCandidateRepository });
    await this.dependencies.matchRepository.save(bound);
    await combineReplayCopies(this.dependencies.matchRepository, bound);
    const opponent = await this.dependencies.opponentRepository.findById(bound.opponentId);
    if (!opponent) return;
    await this.enrichOpponent(opponent, players.opponent, region, [userName, players.user.name], players.opponent.race);
  }

  private async findOrCreateNicknameOnlyOpponent(
    replayOpponent: ReplayMetadataPlayer,
    playedAt: string,
    now: string
  ): Promise<Opponent> {
    const baseId = createStableEntityId("opponent", replayOpponent.name);
    const byBaseId = await this.dependencies.opponentRepository.findById(baseId);
    if (byBaseId && !hasStableOpponentIdentity(byBaseId)) {
      return mergeReplayOpponentSample(byBaseId, replayOpponent, now);
    }

    const detachedId = byBaseId ? createStableEntityId("opponent", `${replayOpponent.name}-${playedAt}`) : baseId;
    const byDetachedId = await this.dependencies.opponentRepository.findById(detachedId);
    if (byDetachedId) {
      return mergeReplayOpponentSample(byDetachedId, replayOpponent, now);
    }

    return createOpponent({
      id: detachedId,
      nickname: replayOpponent.name,
      race: replayOpponent.race,
      now
    });
  }
}

type MutableSyncReplayArchiveResult = {
  -readonly [Key in keyof SyncReplayArchiveResult]: SyncReplayArchiveResult[Key];
};

function replayMatchPlayers(metadata: ReplayMetadata, userName: string): ReplayMatchPlayers | null {
  if (!metadata.players || metadata.players.length !== 2) {
    return null;
  }

  const local = metadata.players.filter(player => playerMatchesUser(player, userName));
  const user = local[0];
  if (local.length !== 1) {
    return null;
  }

  const opponent = metadata.players.find((player) => player !== user);
  return opponent ? { user, opponent } : null;
}

function playerMatchesUser(player: ReplayMetadataPlayer, userName: string): boolean {
  const playerIdentity = normalizePlayerIdentityName(player.name);
  const configuredIdentity = normalizePlayerIdentityName(userName);
  return Boolean(playerIdentity && configuredIdentity && playerIdentity === configuredIdentity);
}

function resultFromUserPlayer(player: ReplayMetadataPlayer): MatchResult {
  if (player.result === "win" || player.result === "loss") {
    return player.result;
  }

  return "unknown";
}

function isLikelySameReplaylessMatch(
  match: Match,
  metadata: ReplayMetadata,
  players: ReplayMatchPlayers,
  opponent: Opponent | undefined
): boolean {
  if (!racesAreCompatible(match.playerRace, players.user.race) ||
    !racesAreCompatible(match.opponentRace, players.opponent.race)) {
    return false;
  }

  if (match.map && metadata.map && normalizeLookup(match.map) !== normalizeLookup(metadata.map)) {
    return false;
  }

  if (match.detectedOpponentName
    ? normalizePlayerIdentityName(match.detectedOpponentName) !== normalizePlayerIdentityName(players.opponent.name)
    : opponent && !opponentMatchesReplayPlayer(opponent, players.opponent.name)) {
    return false;
  }

  return Number.isFinite(replayDistance(match, metadata));
}

function opponentMatchesReplayPlayer(opponent: Opponent, replayName: string): boolean {
  const normalizedReplayName = normalizePlayerIdentityName(replayName);
  if (!normalizedReplayName) {
    return false;
  }

  if (isBarcodeNickname(replayName) && isBarcodeNickname(opponent.nickname)) {
    return normalizedReplayName === normalizePlayerIdentityName(opponent.nickname);
  }

  return opponentMatchesPlayerIdentity(opponent, normalizedReplayName);
}

function opponentMatchesPlayerIdentity(opponent: Opponent, normalizedIdentity: string): boolean {
  return [opponent.nickname, ...opponent.aliases].some(
    (identity) => normalizePlayerIdentityName(identity) === normalizedIdentity
  );
}

function racesAreCompatible(first: Race, second: Race): boolean {
  return first === second || first === "Unknown" || second === "Unknown" || first === "Random" || second === "Random";
}

function repairMatchRacesFromReplay(match: Match, players: ReplayMatchPlayers, now: string): Match {
  const nextPlayerRace =
    match.playerRace === "Unknown" && players.user.race !== "Unknown"
      ? players.user.race
      : match.playerRace;
  const nextOpponentRace =
    match.opponentRace === "Unknown" && players.opponent.race !== "Unknown"
      ? players.opponent.race
      : match.opponentRace;

  if (nextPlayerRace === match.playerRace && nextOpponentRace === match.opponentRace) {
    return match;
  }

  return {
    ...match,
    playerRace: nextPlayerRace,
    opponentRace: nextOpponentRace,
    updatedAt: now
  };
}

function mergeReplayOpponentSample(opponent: Opponent, replayOpponent: ReplayMetadataPlayer, now: string): Opponent {
  const race = opponent.race === "Unknown" ? replayOpponent.race : opponent.race;
  return {
    ...opponent,
    race,
    raceProfiles: {
      ...opponent.raceProfiles,
      [replayOpponent.race]: {
        ...opponent.raceProfiles?.[replayOpponent.race],
        updatedAt: now
      }
    },
    updatedAt: race !== opponent.race ? now : opponent.updatedAt
  };
}

function buildOpponentId(replayOpponent: ReplayMetadataPlayer, playedAt: string): string {
  const profileLink = replayProfileQuery(replayOpponent);
  if (profileLink) {
    return createStableEntityId("opponent", profileLink);
  }

  if (isBarcodeNickname(replayOpponent.name)) {
    return createStableEntityId("opponent", `${replayOpponent.name}-${playedAt}`);
  }

  return createStableEntityId("opponent", replayOpponent.name);
}

function hasStableOpponentIdentity(opponent: Opponent): boolean {
  if (normalizeBattleTagKey(opponent.battleTag)) {
    return true;
  }

  return opponent.id !== createStableEntityId("opponent", opponent.nickname);
}

function shouldAvoidNicknameOnlyStableOpponent(
  replayOpponent: ReplayMetadataPlayer,
  opponent: Opponent
): boolean {
  return !replayProfileQuery(replayOpponent) && hasStableOpponentIdentity(opponent);
}

function shouldDetachNicknameOnlyReplay(
  match: Match,
  opponent: Opponent,
  replayOpponent: ReplayMetadataPlayer
): boolean {
  if (replayProfileQuery(replayOpponent) || !hasStableOpponentIdentity(opponent)) {
    return false;
  }

  if (!opponentMatchesPlayerIdentity(opponent, normalizePlayerIdentityName(replayOpponent.name))) {
    return false;
  }

  const matchTime = Date.parse(match.playedAt);
  const createdTime = Date.parse(opponent.createdAt);
  if (!Number.isFinite(matchTime) || !Number.isFinite(createdTime)) {
    return false;
  }

  return matchTime < createdTime;
}

function replayProfileQuery(replayOpponent: ReplayMetadataPlayer): string | undefined {
  return replayProfileUrl(replayOpponent.toon);
}

function normalizePlayerIdentityName(value: string | undefined): string {
  return (value ?? "")
    .replace(/^(?:<[^>]+>\s*)+/, "")
    .replace(/#\d+$/, "")
    .trim()
    .toLowerCase();
}

function normalizeLookup(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeLimit(value: number | undefined): number {
  if (!Number.isFinite(value) || !value || value < 1) {
    return 25;
  }

  return Math.min(Math.floor(value), 10000);
}

function normalizeBatchSize(value: number | undefined): number {
  if (!Number.isFinite(value) || !value || value < 1) {
    return 100;
  }

  return Math.floor(value);
}

function sortNewestFirst(files: readonly ReplayFile[]): readonly ReplayFile[] {
  return [...files].sort((first, second) => {
    const firstTime = Date.parse(first.modifiedAt ?? "");
    const secondTime = Date.parse(second.modifiedAt ?? "");
    const safeFirstTime = Number.isFinite(firstTime) ? firstTime : 0;
    const safeSecondTime = Number.isFinite(secondTime) ? secondTime : 0;
    return safeSecondTime - safeFirstTime;
  });
}
