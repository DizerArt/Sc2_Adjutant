import { createEnrichmentCandidateSnapshot } from "../../domain/entities/enrichment-candidate-snapshot.js";
import { attachReplayMetadata, type Match, type ReplayMetadata, type ReplayMetadataPlayer } from "../../domain/entities/match.js";
import { updateOpponentMatchResult, type Opponent } from "../../domain/entities/opponent.js";
import type { EnrichmentCandidateRepository } from "../../domain/repositories/enrichment-candidate-repository.js";
import type { MatchRepository } from "../../domain/repositories/match-repository.js";
import type { OpponentRepository } from "../../domain/repositories/opponent-repository.js";
import { bindReplayProfile, linkedReplay, replayDistance } from "../services/replay-identity.js";
import { replayProfileUrl } from "../../domain/value-objects/sc2-profile.js";
import { MergeDuplicateOpponents } from "./merge-duplicate-opponents.js";
import { RebuildOpponentStats } from "./rebuild-opponent-stats.js";
import { isBarcodeNickname } from "../../domain/value-objects/barcode.js";
import type { OpponentEnrichmentService } from "../services/opponent-enrichment-service.js";

export type ProcessNewReplayResult = {
  readonly match: Match;
};

export type ProcessNewReplayOptions = {
  readonly enrichmentService?: OpponentEnrichmentService;
  readonly enrichmentCandidateRepository?: EnrichmentCandidateRepository;
  readonly resolveLocalPlayerNames?: () => Promise<readonly string[]> | readonly string[];
};

export class ProcessNewReplay {
  private readonly clock: () => string;

  constructor(
    private readonly matchRepository: MatchRepository,
    private readonly opponentRepository?: OpponentRepository,
    clock: () => string = () => new Date().toISOString(),
    private readonly options: ProcessNewReplayOptions = {}
  ) {
    this.clock = clock;
  }

  async execute(metadata: ReplayMetadata): Promise<ProcessNewReplayResult | null> {
    // This repository models one opponent; team/FFA replays belong to the overlay analysis.
    if (metadata.players && metadata.players.length > 2) return null;
    const match = await this.findLinkTarget(metadata);

    if (!match) {
      return null;
    }

    const effectiveMetadata = await this.resolveMetadataResult(match, metadata);
    const now = this.clock();
    const replayOpponent = await this.findReplayOpponent(match, effectiveMetadata);
    const replayUser = findReplayUser(effectiveMetadata.players, replayOpponent);
    const raceRepairedMatch = repairMatchRacesFromReplay(match, replayOpponent, replayUser, now);
    const attached = attachReplayMetadata(raceRepairedMatch, effectiveMetadata, now);
    const updatedMatch = this.opponentRepository && replayOpponent
      ? await bindReplayProfile(this.opponentRepository, attached, replayOpponent, now, { candidates: this.options.enrichmentCandidateRepository })
      : attached;
    await this.matchRepository.save(updatedMatch);
    await this.updateOpponentStats(match, updatedMatch);
    await this.updateOpponentRaceProfileFromReplay(updatedMatch, replayOpponent, now);
    await this.enrichOpponentFromReplay(updatedMatch, effectiveMetadata, replayOpponent, replayUser);

    if (this.opponentRepository && updatedMatch.opponentToon) {
      const repositories = {
        opponentRepository: this.opponentRepository, matchRepository: this.matchRepository,
        enrichmentCandidateRepository: this.options.enrichmentCandidateRepository, clock: this.clock
      };
      // The watcher and archive importer must converge before committing the snapshot.
      await new MergeDuplicateOpponents(repositories).execute(true);
      await new RebuildOpponentStats(repositories).execute();
      return { match: (await this.matchRepository.findById(match.id)) ?? updatedMatch };
    }
    return { match: updatedMatch };
  }

  private async resolveMetadataResult(match: Match, metadata: ReplayMetadata): Promise<ReplayMetadata> {
    if (metadata.result && metadata.result !== "unknown") {
      return metadata;
    }

    const userResult = await this.inferResultFromLocalPlayer(metadata);
    if (userResult) {
      return { ...metadata, result: userResult };
    }

    const inferredResult = await this.inferResultFromOpponent(match, metadata);
    return inferredResult ? { ...metadata, result: inferredResult } : metadata;
  }

  private async inferResultFromLocalPlayer(metadata: ReplayMetadata): Promise<Match["result"] | undefined> {
    if (!metadata.players || metadata.players.length === 0) {
      return undefined;
    }

    const configuredNames = await this.options.resolveLocalPlayerNames?.();
    const normalizedLocalNames = new Set(
      (configuredNames ?? [])
        .map((name) => normalizeName(name))
        .filter(Boolean)
    );
    if (normalizedLocalNames.size === 0) {
      return undefined;
    }

    const replayUser = metadata.players.find((player) => normalizedLocalNames.has(normalizeName(player.name)));
    if (replayUser?.result === "win" || replayUser?.result === "loss") {
      return replayUser.result;
    }

    return undefined;
  }

  private async inferResultFromOpponent(match: Match, metadata: ReplayMetadata): Promise<Match["result"] | undefined> {
    if (!this.opponentRepository || !metadata.players || metadata.players.length === 0) {
      return undefined;
    }

    const opponent = await this.opponentRepository.findById(match.opponentId);
    if (!opponent) {
      return undefined;
    }

    const normalizedOpponentName = normalizeName(opponent.nickname);
    const replayOpponent = metadata.players.find(
      (player) =>
        normalizeName(player.name) === normalizedOpponentName &&
        (player.race === match.opponentRace || match.opponentRace === "Unknown")
    );

    if (replayOpponent?.result === "win") {
      return "loss";
    }

    if (replayOpponent?.result === "loss") {
      return "win";
    }

    return undefined;
  }

  private async findLinkTarget(metadata: ReplayMetadata): Promise<Match | null> {
    const matches = await this.matchRepository.findAll();
    const linked = linkedReplay(matches, metadata);
    if (linked) return linked;
    const pending = matches.filter(match => !match.replayPath);
    if (!pending.length) return null;
    const names = new Set((await this.options.resolveLocalPlayerNames?.() ?? []).map(normalizeName).filter(Boolean));
    const players = metadata.players ?? [];
    const local = players.filter(p => names.has(normalizeName(p.name)));
    if (names.size && players.length && local.length !== 1) return null;
    const rival = players.length === 2 && local.length === 1 ? players.find(p => p !== local[0]) : undefined;
    const candidates: { match: Match; distance: number }[] = [];
    for (const match of pending) {
      const distance = metadata.playedAt ? replayDistance(match, metadata) : 0;
      if (!Number.isFinite(distance)) continue;
      if (match.map && metadata.map && normalizeName(match.map) !== normalizeName(metadata.map)) continue;
      const opponent = await this.opponentRepository?.findById(match.opponentId);
      if (opponent && players.length) {
        const known = (match.detectedOpponentName ? [match.detectedOpponentName] : [
          opponent.nickname, opponent.battleTag ?? "", ...opponent.aliases
        ]).map(normalizeName).filter(Boolean);
        if (!(rival ? [rival] : players).some(player => known.includes(normalizeName(player.name)))) continue;
      }
      candidates.push({ match, distance });
    }
    candidates.sort((a, b) => a.distance - b.distance);
    if (candidates.length > 1 && candidates[0].distance === candidates[1].distance) return null;
    return candidates[0]?.match ?? null;
  }

  private async findReplayOpponent(
    match: Match,
    metadata: ReplayMetadata
  ): Promise<ReplayMetadataPlayer | undefined> {
    if (!this.opponentRepository || !metadata.players) {
      return undefined;
    }

    const names = new Set((await this.options.resolveLocalPlayerNames?.() ?? []).map(normalizeName).filter(Boolean));
    const local = metadata.players.filter(p => names.has(normalizeName(p.name)));
    if (metadata.players.length === 2 && local.length === 1) return metadata.players.find(p => p !== local[0]);
    const opponent = await this.opponentRepository.findById(match.opponentId);
    return opponent ? findReplayOpponentForMatch(match, opponent, metadata.players) : undefined;
  }

  private async updateOpponentStats(previousMatch: Match, updatedMatch: Match): Promise<void> {
    if (!this.opponentRepository || previousMatch.result === updatedMatch.result) {
      return;
    }

    const opponent = await this.opponentRepository.findById(updatedMatch.opponentId);
    if (!opponent) {
      return;
    }

    await this.opponentRepository.save(
      updateOpponentMatchResult(opponent, previousMatch.result, updatedMatch.result)
    );
  }

  private async updateOpponentRaceProfileFromReplay(
    match: Match,
    replayOpponent: ReplayMetadataPlayer | undefined,
    now: string
  ): Promise<void> {
    if (!this.opponentRepository || !replayOpponent || replayOpponent.race === "Unknown") {
      return;
    }

    const opponent = await this.opponentRepository.findById(match.opponentId);
    if (!opponent) {
      return;
    }

    const repairedOpponent = promoteReplayRaceProfile(opponent, replayOpponent.race, now);
    if (repairedOpponent !== opponent) {
      await this.opponentRepository.save(repairedOpponent);
    }
  }

  private async enrichOpponentFromReplay(
    match: Match,
    metadata: ReplayMetadata,
    replayOpponentFromMatch: ReplayMetadataPlayer | undefined,
    replayUser: ReplayMetadataPlayer | undefined
  ): Promise<void> {
    if (!this.opponentRepository || !this.options.enrichmentService || !metadata.players) {
      return;
    }

    const opponent = await this.opponentRepository.findById(match.opponentId);
    if (!opponent) {
      return;
    }

    const replayOpponent = replayOpponentFromMatch ?? findReplayOpponentForMatch(match, opponent, metadata.players);
    if (isBarcodeNickname(opponent.nickname) && !isSafeBarcodeReplayOpponent(opponent, replayOpponent)) {
      return;
    }

    if (!replayOpponent?.toon) {
      return;
    }

    const profileQuery = replayProfileUrl(replayOpponent.toon);
    if (!profileQuery) {
      return;
    }

    const enrichment = await this.options.enrichmentService.enrich(opponent, {
      nickname: replayOpponent.name,
      profileLink: profileQuery,
      race: replayOpponent.race,
      excludedNicknames: await this.localPlayerIdentityNames(replayUser)
    });

    if (!enrichment.bestCandidate) {
      return;
    }

    const capturedAt = this.clock();
    const snapshots = enrichment.candidates.map((candidate) =>
      createEnrichmentCandidateSnapshot(
        opponent.id,
        candidate,
        enrichment.bestCandidate === candidate,
        capturedAt
      )
    );

    await this.opponentRepository.save(enrichment.opponent);
    await this.options.enrichmentCandidateRepository?.replaceForOpponent(opponent.id, snapshots);
  }

  private async localPlayerIdentityNames(
    replayUser: ReplayMetadataPlayer | undefined
  ): Promise<readonly string[]> {
    const names = new Set<string>();
    const configuredNames = await this.options.resolveLocalPlayerNames?.();
    for (const name of configuredNames ?? []) {
      const normalized = name.trim();
      if (normalized) {
        names.add(normalized);
      }
    }

    if (replayUser?.name.trim()) {
      names.add(replayUser.name.trim());
    }

    return [...names];
  }
}

function normalizeName(value: string): string {
  return value.replace(/^(?:<[^>]+>\s*)+/, "").replace(/#\d+$/, "").trim().toLowerCase();
}

function repairMatchRacesFromReplay(
  match: Match,
  replayOpponent: ReplayMetadataPlayer | undefined,
  replayUser: ReplayMetadataPlayer | undefined,
  now: string
): Match {
  const nextOpponentRace =
    match.opponentRace === "Unknown" && replayOpponent && replayOpponent.race !== "Unknown"
      ? replayOpponent.race
      : match.opponentRace;
  const nextPlayerRace =
    match.playerRace === "Unknown" && replayUser && replayUser.race !== "Unknown"
      ? replayUser.race
      : match.playerRace;

  if (nextOpponentRace === match.opponentRace && nextPlayerRace === match.playerRace) {
    return match;
  }

  return {
    ...match,
    opponentRace: nextOpponentRace,
    playerRace: nextPlayerRace,
    updatedAt: now
  };
}

function findReplayUser(
  players: readonly ReplayMetadataPlayer[] | undefined,
  replayOpponent: ReplayMetadataPlayer | undefined
): ReplayMetadataPlayer | undefined {
  if (!players || players.length !== 2 || !replayOpponent) {
    return undefined;
  }

  return players.find((player) => player !== replayOpponent);
}

function isSafeBarcodeReplayOpponent(
  opponent: Opponent,
  replayOpponent: ReplayMetadataPlayer | undefined
): boolean {
  if (!replayOpponent) {
    return false;
  }

  if (!isBarcodeNickname(opponent.nickname)) {
    return true;
  }

  return (
    normalizeName(replayOpponent.name) === normalizeName(opponent.nickname) ||
    isBarcodeNickname(replayOpponent.name)
  );
}

function promoteReplayRaceProfile(opponent: Opponent, replayRace: ReplayMetadataPlayer["race"], now: string): Opponent {
  if (replayRace === "Unknown") {
    return opponent;
  }

  const unknownProfile = opponent.raceProfiles?.Unknown;
  const currentProfile = opponent.raceProfiles?.[replayRace];
  const nextProfile = {
    ...unknownProfile,
    ...currentProfile,
    mmrAtLastMatch:
      currentProfile?.mmrAtLastMatch ?? unknownProfile?.mmrAtLastMatch ?? opponent.mmrAtLastMatch,
    league: currentProfile?.league ?? unknownProfile?.league ?? opponent.league,
    totalGamesAtLastMatch: currentProfile?.totalGamesAtLastMatch ?? unknownProfile?.totalGamesAtLastMatch,
    strategyTags: currentProfile?.strategyTags ?? unknownProfile?.strategyTags ?? opponent.strategyTags,
    notes: currentProfile?.notes ?? unknownProfile?.notes ?? opponent.notes,
    confidenceScore: currentProfile?.confidenceScore ?? unknownProfile?.confidenceScore ?? opponent.confidenceScore,
    updatedAt: now
  };
  const nextRace = opponent.race === "Unknown" ? replayRace : opponent.race;
  const raceChanged = nextRace !== opponent.race;
  const profileChanged =
    currentProfile?.mmrAtLastMatch !== nextProfile.mmrAtLastMatch ||
    currentProfile?.league !== nextProfile.league ||
    currentProfile?.totalGamesAtLastMatch !== nextProfile.totalGamesAtLastMatch ||
    currentProfile?.confidenceScore !== nextProfile.confidenceScore ||
    currentProfile?.strategyTags !== nextProfile.strategyTags ||
    currentProfile?.notes !== nextProfile.notes;

  if (!raceChanged && !profileChanged) {
    return opponent;
  }

  return {
    ...opponent,
    race: nextRace,
    raceProfiles: {
      ...opponent.raceProfiles,
      [replayRace]: nextProfile
    },
    updatedAt: now
  };
}

function findReplayOpponentForMatch(
  match: Match,
  opponent: Opponent,
  players: readonly ReplayMetadataPlayer[]
): ReplayMetadataPlayer | undefined {
  const known = [match.detectedOpponentName ?? "", opponent.nickname, ...opponent.aliases].map(normalizeName).filter(Boolean);
  const byName = players.filter(p => known.includes(normalizeName(p.name)));
  // A race or Victory/Defeat alone cannot identify the opponent in a mirror.
  return byName.length === 1 ? byName[0] : undefined;
}
