import type { Opponent } from "../../domain/entities/opponent.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { Race } from "../../domain/value-objects/race.js";
import type { KeyStatus } from "./analysis.js";

export type TagSelection = { matchId: string; opponentId: string; race: Race };
export type TagSuggestion = { id: string; second: number; count?: number; reason?: string };
export type TagResult = { suggestions: TagSuggestion[]; model?: string; tracked?: boolean; usage?: { total: number | null; estimatedUsd?: number | null; billedUsd?: number | null } | null };
export type TagChange = { text: string } | { remove: number } | { suggestions: string[] };
export type ApplyTags = (race: Race, expected: readonly string[], suggestions: string[]) => Promise<void>;
export type TagBridge = {
  status(): Promise<KeyStatus>;
  local(selection: TagSelection): Promise<TagResult>;
  suggest(selection: TagSelection, language: AppLanguage, model: string): Promise<TagResult>;
  edit(change: TagChange & { opponentId: string; race: Race; expected: readonly string[] }): Promise<{ opponent: Opponent }>;
};
