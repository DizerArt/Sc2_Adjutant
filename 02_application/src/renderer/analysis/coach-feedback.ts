import { createContext } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { CoachRun, ReplayData } from "../../shared/ipc/analysis.js";
import { containsFeedbackSecret } from "../../shared/ipc/feedback.js";
import { clock } from "./replay.js";

export type CoachReport = {
  /** Used by the native file chooser only. Never include it in the feedback text. */
  readonly localReplayId: string;
  readonly model: string;
  readonly skill: string;
  readonly language: AppLanguage;
  readonly patch?: string;
  readonly matchup?: string;
  readonly source?: "sc2" | "tracker";
  readonly moment: string;
  readonly roundedGap?: number;
};

export const CoachFeedbackContext = createContext<((report: CoachReport) => void) | undefined>(undefined);

// Older responses only stored a band. The original centre cannot be
// reconstructed if either endpoint might have been clipped.
export function estimateDifference(recorded: number, band: {low: number; high: number}, estimate?: number) {
  if (!Number.isInteger(recorded) || recorded <= 0 || recorded > 10000 ||
    !Number.isInteger(band.low) || !Number.isInteger(band.high) ||
    band.low < 0 || band.high > 10000 || band.low > band.high ||
    (estimate == null && (band.low === 0 || band.high === 10000))) return undefined;
  const centre = estimate ?? (band.low + band.high) / 2;
  if (!Number.isInteger(centre) || centre < band.low || centre > band.high) return undefined;
  return centre - recorded;
}

// Freeze the selected response, independent of the settings for the next run.
export function coachReport(run: CoachRun, game: Pick<ReplayData, "id" | "players" | "patch" | "game_seconds">,
  pid: number, language: AppLanguage, seconds: number): CoachReport {
  const player = game.players.find(p => p.pid === pid);
  const opponent = game.players.length === 2 && game.players.find(p => p.team !== player?.team);
  const levels = run.review?.player_levels;
  const row = levels && "players" in levels && levels.players.find(p => p.pid === pid && p.role === "you");
  const gap = row && row.band && player?.replay_mmr != null
    ? estimateDifference(player.replay_mmr, row.band, row.estimate) : undefined;
  const race = (value: unknown) => value === "Terran" ? "T" : value === "Protoss" ? "P" : value === "Zerg" ? "Z" : "";
  const own = race(player?.race), other = opponent && race(opponent.race);
  return {
    localReplayId: game.id,
    model: /^(?:gpt-|(?:anthropic|gemini|kimi|qwen|openrouter):)[a-zA-Z0-9._:/-]{1,120}$/.test(run.model) &&
      !containsFeedbackSecret(run.model) ? run.model : "unknown",
    skill: /^v\d{1,3}\.\d{1,3}$/.test(run.skill) ? run.skill : "unknown",
    language,
    patch: game.patch && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(game.patch) ? game.patch : undefined,
    matchup: own && other ? own + "v" + other : undefined,
    source: run.positionSummary == null ? undefined : run.positionSummary ? "sc2" : "tracker",
    moment: clock(Math.min(game.game_seconds, seconds)),
    // Round ties symmetrically, including negative errors.
    roundedGap: gap == null ? undefined : Math.sign(gap) * Math.round(Math.abs(gap) / 100) * 100 || 0,
  };
}

export const ratings = { helpful: "coachHelpful", partly: "coachPartly", missed: "coachMissed" } as const;
export const topics = { opening: "coachTopicOpening", macro: "coachTopicMacro", scouting: "scouting",
  fights: "coachTopicFights", advice: "coachTopicAdvice", mmr: "coachTopicMmr" } as const;
export type CoachVote = {
  rating?: keyof typeof ratings;
  areas: (keyof typeof topics)[];
  includeGap: boolean;
  includeMoment: boolean;
};
export const initialVote: CoachVote = { areas: [], includeGap: false, includeMoment: false };
export const signed = (n: number) => n > 0 ? "+" + n : String(n);

// Explicit allowlist. Keep the two lines stable across locales for the
// developer, then append only the player's own optional comment.
export function coachFeedbackMessage(report: CoachReport, vote: CoachVote, comment: string) {
  const tags = [
    "AI Coach", "rating=" + (vote.rating ?? "-"),
    vote.areas.length && "topics=" + Object.keys(topics).filter(t => vote.areas.some(a => a === t)).join(","),
    vote.includeMoment && "at=" + report.moment,
    vote.includeGap && report.roundedGap != null && "mmr_gap_100=" + signed(report.roundedGap),
  ].filter(Boolean);
  const context = ["coach=" + report.skill, "model=" + report.model, "lang=" + report.language,
    report.patch && "patch=" + report.patch, report.matchup && "matchup=" + report.matchup,
    report.source && "positions=" + report.source].filter(Boolean);
  return [tags.join(" "), context.join(" "), comment.trim()].filter(Boolean).join("\n");
}
