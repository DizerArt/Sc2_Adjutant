import {
  findOpponent,
  findUserPlayer,
  type GameSession,
  type GameSessionPlayer
} from "../../domain/entities/game-session.js";
import { createMatch, previousMeetings, type Match, type MatchResult } from "../../domain/entities/match.js";
import {
  createOpponent,
  recordOpponentMatch,
  updateOpponentMatchResult,
  type Opponent
} from "../../domain/entities/opponent.js";
import type { EnrichmentCandidateRepository } from "../../domain/repositories/enrichment-candidate-repository.js";
import { MergeDuplicateOpponents } from "./merge-duplicate-opponents.js";
import { RebuildOpponentStats } from "./rebuild-opponent-stats.js";
import type { MatchRepository } from "../../domain/repositories/match-repository.js";
import type { OpponentRepository } from "../../domain/repositories/opponent-repository.js";
import { toonFromProfileUrl, toonFromProfileId, validToon, profileOpponentId } from "../../domain/value-objects/sc2-profile.js";
import { isBarcodeNickname } from "../../domain/value-objects/barcode.js";
import { battleTagsMatch, normalizeBattleTagKey } from "../../domain/value-objects/battle-tag.js";
import { createStableEntityId } from "../../domain/value-objects/entity-id.js";

const SAME_START_WINDOW_MS = 5_000;

export type RegisterDetectedGameInput = {
  readonly session: GameSession;
  readonly opponent?: GameSessionPlayer;
  readonly userName?: string;
};

export type RegisterDetectedGameResult = {
  readonly opponent: Opponent;
  readonly match: Match;
  readonly createdOpponent: boolean;
  readonly previousMeetings: ReturnType<typeof previousMeetings>;
};

export type RegisterDetectedGameDependencies = {
  readonly opponentRepository: OpponentRepository;
  readonly matchRepository: MatchRepository;
  readonly enrichmentCandidateRepository?: EnrichmentCandidateRepository;
  readonly clock?: () => string;
};

export class RegisterDetectedGame {
  private readonly clock: () => string;

  constructor(private readonly dependencies: RegisterDetectedGameDependencies) {
    this.clock = dependencies.clock ?? (() => new Date().toISOString());
  }

  async execute(input: RegisterDetectedGameInput): Promise<RegisterDetectedGameResult | null> {
    if (!input.session.isActive || input.session.mode !== "ranked-1v1") {
      return null;
    }

    const opponentPlayer = input.opponent ?? findOpponent(input.session, input.userName);
    const player = findPlayer(input.session, opponentPlayer, input.userName);

    if (!opponentPlayer || !player) {
      return null;
    }

    if (isLocalPlayer(opponentPlayer, player, input.userName)) {
      return null;
    }

    const opponentSample = sanitizeOpponentPlayerProfileLink(opponentPlayer, player);
    const now = this.clock();
    const opponentId = buildOpponentId(opponentSample, input.session);
    const firstExistingOpponent = await findExistingOpponent(
      this.dependencies.opponentRepository,
      this.dependencies.matchRepository,
      opponentId,
      opponentSample
    );
    const firstEffectiveOpponentId = firstExistingOpponent?.id ??
      (await this.dependencies.opponentRepository.findById(opponentId)
        ? createStableEntityId("opponent", opponentId + "-" + input.session.id) : opponentId);
    const result = resultFromPlayer(player.result);
    const detectedMatch = createMatch({
      id: buildMatchId(input.session),
      opponentId: firstEffectiveOpponentId,
      playedAt: input.session.startedAt ?? input.session.detectedAt,
      liveStartedAt: input.session.startedAt,
      detectedOpponentName: opponentSample.name,
      liveOpponentKey: opaqueLink(opponentSample) ? opponentId : undefined,
      playerRace: player.race,
      opponentRace: opponentSample.race,
      result,
      now
    });
    let existingMatch =
      (await this.dependencies.matchRepository.findById(detectedMatch.id)) ??
      (await findReusableLiveMatch(
        this.dependencies.matchRepository,
        this.dependencies.opponentRepository,
        detectedMatch,
        opponentSample
      ));
    const nativeToon = toonFromProfileUrl(opponentSample.profileLink);
    if (existingMatch && !existingMatch.replayPath && nativeToon && existingMatch.opponentId !== firstEffectiveOpponentId) {
      existingMatch = await this.confirmLiveProfile(existingMatch, nativeToon, opponentSample, firstEffectiveOpponentId, now);
    }
    const matchOpponent =
      existingMatch
        ? await this.dependencies.opponentRepository.findById(existingMatch.opponentId)
        : null;
    const existingOpponent = matchOpponent ?? firstExistingOpponent;
    const createdOpponent = existingOpponent === null;
    const effectiveOpponentId = existingMatch?.opponentId ?? existingOpponent?.id ?? firstEffectiveOpponentId;
    const baseOpponent = existingOpponent
      ? mergeLocalOpponentSample(existingOpponent, {
          ...opponentSample,
          race: existingMatch ? liveRace(existingMatch.opponentRace, opponentSample.race) : opponentSample.race
        }, now)
      : createOpponent({
        id: effectiveOpponentId,
        nickname: opponentSample.name,
        race: opponentSample.race,
        battleTag: opponentSample.battleTag,
        mmrAtLastMatch: opponentSample.mmr,
        now
      });
    const match =
      detectedMatch.opponentId === effectiveOpponentId
        ? detectedMatch
        : {
          ...detectedMatch,
          opponentId: effectiveOpponentId,
          updatedAt: now
        };
    const nextMatch = existingMatch ? mergeDetectedMatch(existingMatch, match, now) : match;
    const updatedOpponent =
      existingMatch === null
        ? recordOpponentMatch(baseOpponent, nextMatch.result, nextMatch.playedAt, opponentSample.mmr)
        : updateOpponentMatchResult(baseOpponent, existingMatch.result, nextMatch.result);

    await this.dependencies.opponentRepository.save(updatedOpponent);
    await this.dependencies.matchRepository.save(nextMatch);

    return {
      opponent: updatedOpponent,
      match: nextMatch,
      previousMeetings: previousMeetings(await this.dependencies.matchRepository.findByOpponentId(effectiveOpponentId), nextMatch),
      createdOpponent
    };
  }

  /** A later /game sample can provide an exact toon after an ambiguous name.
   * Only a card created for this game can be promoted as a whole. Never move
   * an older card's notes or wins just because the current names are equal. */
  private async confirmLiveProfile(
    match: Match, toon: string, player: GameSessionPlayer, targetId: string, now: string
  ): Promise<Match> {
    const { opponentRepository, matchRepository } = this.dependencies;
    const source = await opponentRepository.findById(match.opponentId);
    if (!source) return match;
    const target = await opponentRepository.findById(targetId);
    const previous = toonFromProfileId(source.id) ?? validToon(source.profileToon);
    const otherGames = (await matchRepository.findByOpponentId(source.id)).some(m => m.id !== match.id);
    if (previous === toon || (!previous && !otherGames)) {
      await opponentRepository.save({ ...source, profileToon: toon });
      if (!target) return match;
      await new MergeDuplicateOpponents(this.dependencies).execute(true);
    } else {
      if (!target) {
        await opponentRepository.save(createOpponent({ id: targetId, nickname: player.name, race: player.race, now }));
      }
      await matchRepository.save({ ...match, opponentId: targetId, updatedAt: now });
    }
    await new RebuildOpponentStats(this.dependencies).execute();
    return await matchRepository.findById(match.id) ?? match;
  }
}

function isLocalPlayer(
  opponent: GameSessionPlayer,
  player: GameSessionPlayer,
  userName: string | undefined
): boolean {
  if (opponent.isUser === true) {
    return true;
  }

  const normalizedOpponent = normalizePlayerIdentityName(opponent.name);
  if (!normalizedOpponent) {
    return false;
  }

  const normalizedPlayer = normalizePlayerIdentityName(player.name);
  const normalizedUserName = normalizePlayerIdentityName(userName);

  return (
    Boolean(normalizedPlayer && normalizedOpponent === normalizedPlayer) ||
    Boolean(normalizedUserName && normalizedOpponent === normalizedUserName)
  );
}

function sanitizeOpponentPlayerProfileLink(
  opponent: GameSessionPlayer,
  player: GameSessionPlayer
): GameSessionPlayer {
  const opponentProfileLink = normalizeProfileLink(opponent.profileLink);
  const opponentBattleTag = safeOpponentBattleTag(opponent.battleTag, player.battleTag);
  const safeOpponent = opponentBattleTag === opponent.battleTag ? opponent : { ...opponent, battleTag: opponentBattleTag };

  if (!opponentProfileLink) {
    return safeOpponent;
  }

  return opponentProfileLink === normalizeProfileLink(player.profileLink)
    ? { ...safeOpponent, profileLink: undefined }
    : safeOpponent;
}

function safeOpponentBattleTag(
  opponentBattleTag: string | undefined,
  userBattleTag: string | undefined
): string | undefined {
  const normalizedOpponentBattleTag = normalizeBattleTagKey(opponentBattleTag);
  if (!normalizedOpponentBattleTag) {
    return undefined;
  }

  return normalizedOpponentBattleTag === normalizeBattleTagKey(userBattleTag) ? undefined : opponentBattleTag;
}

async function findReusableLiveMatch(
  matchRepository: MatchRepository,
  opponentRepository: OpponentRepository,
  detectedMatch: Match,
  opponentPlayer: GameSessionPlayer
): Promise<Match | null> {
  const matches = isBarcodeNickname(opponentPlayer.name)
    ? await findReusableBarcodeLiveMatches(matchRepository, opponentRepository, opponentPlayer)
    : await matchRepository.findByOpponentId(detectedMatch.opponentId);
  const detectedTime = Date.parse(detectedMatch.playedAt);

  if (!Number.isFinite(detectedTime)) {
    return null;
  }

  return (
    [...matches]
      .filter((match) => isLikelySameLiveMatch(match, detectedMatch, detectedTime))
      .sort((first, second) => replaylessDistance(first, detectedTime) - replaylessDistance(second, detectedTime))[0] ??
    null
  );
}

async function findReusableBarcodeLiveMatches(
  matchRepository: MatchRepository,
  opponentRepository: OpponentRepository,
  opponentPlayer: GameSessionPlayer
): Promise<readonly Match[]> {
  const [matches, opponents] = await Promise.all([
    matchRepository.findAll(),
    opponentRepository.findAll()
  ]);
  const matchingOpponentIds = new Set(
    opponents
      .filter((opponent) => opponentMatchesPlayerIdentity(opponent, opponentPlayer.name))
      .map((opponent) => opponent.id)
  );

  return matches.filter((match) => matchingOpponentIds.has(match.opponentId));
}

function isLikelySameLiveMatch(match: Match, detectedMatch: Match, detectedTime: number): boolean {
  if (match.id === detectedMatch.id) {
    return false;
  }

  if (
    !racesAreCompatible(match.playerRace, detectedMatch.playerRace) ||
    !racesAreCompatible(match.opponentRace, detectedMatch.opponentRace)
  ) {
    return false;
  }

  const matchTime = Date.parse(match.playedAt);
  if (!Number.isFinite(matchTime)) {
    return false;
  }

  // A replay can arrive before the last /game sample. Its end time is not
  // a new session. Conversely a finished game must never absorb a rematch.
  if (match.replayPath) {
    // Archive sync may finish before the client's final poll. Compare
    // starts even when the row was imported without a live session id.
    const start = match.liveStartedAt
      ? Date.parse(match.liveStartedAt)
      : match.durationSeconds ? matchTime - match.durationSeconds * 1000 : NaN;
    return Boolean(detectedMatch.liveStartedAt) && detectedTime < matchTime &&
      Math.abs(detectedTime - start) <= SAME_START_WINDOW_MS;
  }
  if (match.result !== "unknown") {
    const start = Date.parse(match.liveStartedAt ?? match.playedAt);
    return detectedMatch.result !== "unknown" && Math.abs(detectedTime - start) <= SAME_START_WINDOW_MS;
  }
  if (match.liveStartedAt && detectedMatch.liveStartedAt && detectedMatch.result === "unknown") {
    return Math.abs(detectedTime - matchTime) <= SAME_START_WINDOW_MS;
  }
  // Old sessions without a reliable game clock can only be reattached
  // while unresolved. The client may supply the clock only at game end.
  return Math.abs(detectedTime - matchTime) <= 45 * 60 * 1000;
}

function replaylessDistance(match: Match, detectedTime: number): number {
  const matchTime = Date.parse(match.playedAt);
  return Number.isFinite(matchTime) ? Math.abs(matchTime - detectedTime) : Number.POSITIVE_INFINITY;
}

function racesAreCompatible(first: Match["playerRace"], second: Match["playerRace"]): boolean {
  return first === second || first === "Unknown" || second === "Unknown" || first === "Random" || second === "Random";
}

function findPlayer(
  session: GameSession,
  opponent: GameSessionPlayer | null | undefined,
  userName?: string
): GameSessionPlayer | null {
  return findUserPlayer(session, userName);
}

function resultFromPlayer(result: GameSessionPlayer["result"]): MatchResult {
  if (result === "Victory") {
    return "win";
  }

  if (result === "Defeat") {
    return "loss";
  }

  return "unknown";
}

function buildOpponentId(opponent: GameSessionPlayer, session: GameSession): string {
  const toon = toonFromProfileUrl(opponent.profileLink);
  if (toon) return profileOpponentId(toon);
  const battleTagKey = normalizeBattleTagKey(opponent.battleTag);
  if (battleTagKey) {
    return createStableEntityId("opponent", battleTagKey);
  }

  if (opponent.profileLink) {
    return createStableEntityId("opponent", opponent.profileLink);
  }

  // Barcode nicknames (`IIIIIII`, `lllll`, ...) are visually identical for many
  // unrelated players. Anchor the id to the active game's start so the same
  // active game keeps the same id, but a future barcode game with the same
  // glyphs creates a fresh, separate record instead of colliding.
  if (isBarcodeNickname(opponent.name)) {
    const anchor = session.startedAt ?? session.detectedAt;
    return createStableEntityId("opponent", `${opponent.name}-${anchor}`);
  }
  return createStableEntityId("opponent", opponent.name);
}

function buildMatchId(session: GameSession): string {
  return createStableEntityId("match", session.id);
}

function normalizePlayerIdentityName(value: string | undefined): string {
  return (value ?? "")
    .replace(/^(?:<[^>]+>\s*)+/, "")
    .replace(/(?:\s*<[^>]+>)+$/, "")
    .replace(/#\d+$/, "")
    .trim()
    .toLowerCase();
}

function normalizeProfileLink(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function opponentMatchesPlayerIdentity(opponent: Opponent, playerName: string): boolean {
  const normalizedPlayerName = normalizePlayerIdentityName(playerName);
  if (!normalizedPlayerName) {
    return false;
  }

  return [opponent.nickname, ...opponent.aliases].some(
    (identity) => normalizePlayerIdentityName(identity) === normalizedPlayerName
  );
}

function opaqueLink(player: GameSessionPlayer) {
  return /^battlenet::\/\/starcraft\/profile\/[1-9]\d*\/[1-9]\d*$/i.test(player.profileLink?.trim() ?? "");
}

async function findExistingOpponent(
  repository: OpponentRepository,
  matches: MatchRepository,
  opponentId: string,
  opponentPlayer: GameSessionPlayer
): Promise<Opponent | null> {
  const opponents = await repository.findAll();
  const linked = toonFromProfileUrl(opponentPlayer.profileLink);
  if (linked) {
    return opponents.find(o => o.id === opponentId) ??
      opponents.find(o => (toonFromProfileId(o.id) ?? validToon(o.profileToon)) === linked) ?? null;
  }
  if (normalizeProfileLink(opponentPlayer.profileLink)) {
    const direct = await repository.findById(opponentId);
    if (direct || !opaqueLink(opponentPlayer)) return direct;
    // Archive sync may have replaced the provisional id with a canonical
    // profile. Reuse an opaque link only when a replay tied it to one profile.
    const verified = (await matches.findAll()).filter(m =>
      m.liveOpponentKey === opponentId && m.replayPath && validToon(m.opponentToon));
    if (new Set(verified.map(m => m.opponentToon)).size !== 1) return null;
    return repository.findById(verified[0].opponentId);
  }
  if (normalizeBattleTagKey(opponentPlayer.battleTag)) {
    const byTag = opponents.filter(o => battleTagsMatch(o.battleTag, opponentPlayer.battleTag));
    return byTag.length === 1 ? byTag[0] : null;
  }
  if (isBarcodeNickname(opponentPlayer.name)) return null;
  const byName = opponents.filter(o => opponentMatchesPlayerIdentity(o, opponentPlayer.name));
  return byName.length === 1 ? byName[0] : null;
}

function liveRace(previous: Match["opponentRace"], current: Match["opponentRace"]) {
  if (current === "Unknown" || (current === "Random" && previous !== "Unknown")) return previous;
  return current;
}

function mergeDetectedMatch(existingMatch: Match, detectedMatch: Match, now: string): Match {
  return {
    ...existingMatch,
    liveStartedAt: existingMatch.liveStartedAt ?? detectedMatch.liveStartedAt,
    detectedOpponentName: existingMatch.detectedOpponentName ?? detectedMatch.detectedOpponentName,
    liveOpponentKey: existingMatch.liveOpponentKey ?? detectedMatch.liveOpponentKey,
    playerRace: liveRace(existingMatch.playerRace, detectedMatch.playerRace),
    opponentRace: liveRace(existingMatch.opponentRace, detectedMatch.opponentRace),
    result: existingMatch.result === "unknown" ? detectedMatch.result : existingMatch.result,
    updatedAt: now
  };
}

function mergeLocalOpponentSample(opponent: Opponent, opponentPlayer: GameSessionPlayer, now: string): Opponent {
  // A known account can play several ladders. Never seed a new race with
  // the rating or league of the previous one.
  const nextRace = opponentPlayer.race === "Unknown" ? opponent.race : opponentPlayer.race;
  const previous = opponent.raceProfiles?.[nextRace];
  const changedRace = nextRace !== opponent.race;
  const nextMmr = normalizeSessionMmr(opponentPlayer.mmr);
  const nextBattleTag = safeOpponentBattleTag(opponentPlayer.battleTag, undefined);
  const battleTagChanged = nextBattleTag !== undefined && !battleTagsMatch(opponent.battleTag, nextBattleTag);

  return {
    ...opponent,
    race: nextRace,
    raceProfiles:
      nextMmr === undefined && !changedRace
        ? opponent.raceProfiles
        : {
          ...opponent.raceProfiles,
          [nextRace]: {
            ...(changedRace ? { notes: [], strategyTags: [] } : {}),
            ...previous,
            mmrAtLastMatch: nextMmr ?? previous?.mmrAtLastMatch,
            updatedAt: now
          }
        },
    mmrAtLastMatch: nextMmr ?? (changedRace ? previous?.mmrAtLastMatch : opponent.mmrAtLastMatch),
    league: changedRace ? previous?.league : opponent.league,
    confidenceScore: changedRace ? previous?.confidenceScore : opponent.confidenceScore,
    battleTag: nextBattleTag ?? opponent.battleTag,
    updatedAt: changedRace || nextMmr !== undefined || battleTagChanged ? now : opponent.updatedAt
  };
}

function normalizeSessionMmr(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}
