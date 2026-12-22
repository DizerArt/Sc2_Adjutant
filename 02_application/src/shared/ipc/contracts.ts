import type { DiagnosticsReport } from "../../application/use-cases/run-diagnostics.js";
import type {
  GetMatchDetailsRequest,
  GetMatchDetailsResponse
} from "../../application/use-cases/get-match-details.js";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type {
  ToggleMatchFavoriteRequest,
  ToggleMatchFavoriteResponse
} from "../../application/use-cases/toggle-match-favorite.js";
import type {
  ReplaySyncMode,
  SyncReplayArchiveResult
} from "../../application/use-cases/sync-replay-archive.js";
import type {
  AppSettings,
  OverlayPosition,
  UpdateAppSettingsInput
} from "../../domain/entities/app-settings.js";
import type { EnrichmentCandidateSnapshot } from "../../domain/entities/enrichment-candidate-snapshot.js";
import type { Opponent, UpdateOpponentProfileInput } from "../../domain/entities/opponent.js";
import type { Race } from "../../domain/value-objects/race.js";

export type {
  VoiceOpponentSpeechData,
  VoiceMatchSpeechData,
  VoiceSpeakEvent
} from "./voice-contracts.js";

import type { VoiceSpeakEvent } from "./voice-contracts.js";

export type RendererDiagnosticsResponse = DiagnosticsReport;

export type AppVersionResponse = {
  readonly version: string;
};

export type RendererSettingsResponse = {
  readonly settings: AppSettings;
};

export type SaveSettingsRequest = UpdateAppSettingsInput;

export type RendererOpponentsResponse = {
  readonly opponents: readonly Opponent[];
};

export type AddOpponentNoteRequest = {
  readonly opponentId: string;
  readonly note: string;
  readonly race?: Race;
};

export type AddOpponentNoteResponse = {
  readonly opponent: Opponent;
};

export type EditOpponentNoteRequest = AddOpponentNoteRequest & {
  readonly noteIndex: number;
  readonly expectedNote: string;
};

export type RemoveOpponentNoteRequest = {
  readonly expectedNote?: string;
  readonly opponentId: string;
  readonly noteIndex: number;
  readonly race?: Race;
};

export type RemoveOpponentNoteResponse = {
  readonly opponent: Opponent;
};

export type UpdateOpponentProfileRequest = UpdateOpponentProfileInput & {
  readonly opponentId: string;
};

export type UpdateOpponentProfileResponse = {
  readonly opponent: Opponent;
};

export type ListOpponentCandidatesRequest = {
  readonly opponentId: string;
};

export type ListOpponentCandidatesResponse = {
  readonly candidates: readonly EnrichmentCandidateSnapshot[];
};

export type RendererMatchesResponse = {
  readonly items: readonly MatchHistoryItem[];
};

export type MatchDetailsRequest = GetMatchDetailsRequest;

export type MatchDetailsResponse = GetMatchDetailsResponse;

export type MatchFavoriteRequest = ToggleMatchFavoriteRequest;

export type MatchFavoriteResponse = ToggleMatchFavoriteResponse;

export type RevealReplayRequest = {
  readonly matchId: string;
  readonly replayPath: string;
};

export type SyncReplaysRequest = {
  readonly mode: ReplaySyncMode;
  readonly limit?: number;
};

export type SyncReplaysResponse = SyncReplayArchiveResult;

export type SyncReplaysProgress = SyncReplayArchiveResult;

export type ClearStatsResponse = {
  readonly clearedAt: string;
};

export type RebuildStatsResponse = {
  readonly inspectedCount: number;
  readonly rebuiltCount: number;
};

export type MonitoringStatus = {
  readonly running: boolean;
  readonly currentSession?: MonitoringSessionStatus;
  readonly lastDetectedOpponent?: string;
  readonly lastSavedMatchId?: string;
  readonly lastSavedAt?: string;
  readonly lastError?: string;
};

export type MonitoringSessionStatus = {
  /** Stable across polls and profile enrichment in Compose. */
  readonly id?: string;
  readonly active: boolean;
  readonly mode: string;
  readonly detectedAt: string;
  readonly players: readonly MonitoringSessionPlayer[];
};

export type MonitoringSessionPlayer = {
  readonly name: string;
  readonly race: string;
  readonly mmr?: number;
  readonly isUser?: boolean;
  readonly result?: "Victory" | "Defeat" | "Undecided" | "Unknown";
};

export type ReplayWatcherStatus = {
  readonly running: boolean;
  readonly directory?: string;
  readonly lastReplayPath?: string;
  readonly lastLinkedMatchId?: string;
  readonly lastError?: string;
};

export type WindowMode = {
  readonly maximized: boolean;
  readonly fullscreen: boolean;
};

/**
 * Compact-mode window request. When `compact` is true the main process shrinks
 * the window to the given content size and shifts it by `offsetX`/`offsetY` so
 * the information block stays pinned exactly where it was rendered on screen.
 */
export type SetCompactWindowRequest =
  | { readonly compact: false }
  | {
      readonly compact: true;
      readonly offsetX: number;
      readonly offsetY: number;
      readonly width: number;
      readonly height: number;
    };

export type Sc2AssistantBridge = {
  readonly feedback?: import("./feedback.js").FeedbackBridge;
  readonly strategy?: import("./strategy-tags.js").TagBridge;
  readonly updates?: import("./updates.js").UpdateBridge;
  readonly notebook?: import("./notebook.js").NotebookBridge;
  readonly editOpponentNote?: (request: EditOpponentNoteRequest) => Promise<AddOpponentNoteResponse>;
  readonly analysis?: import("./analysis.js").AnalysisBridge;
  readonly version: string;
  readonly getAppVersion: () => Promise<AppVersionResponse>;
  readonly getDiagnostics: () => Promise<RendererDiagnosticsResponse>;
  readonly getSettings: () => Promise<RendererSettingsResponse>;
  readonly saveSettings: (request: SaveSettingsRequest) => Promise<RendererSettingsResponse>;
  readonly listOpponents: () => Promise<RendererOpponentsResponse>;
  readonly addOpponentNote: (request: AddOpponentNoteRequest) => Promise<AddOpponentNoteResponse>;
  readonly removeOpponentNote: (request: RemoveOpponentNoteRequest) => Promise<RemoveOpponentNoteResponse>;
  readonly updateOpponentProfile: (request: UpdateOpponentProfileRequest) => Promise<UpdateOpponentProfileResponse>;
  readonly listOpponentCandidates: (request: ListOpponentCandidatesRequest) => Promise<ListOpponentCandidatesResponse>;
  readonly listMatches: () => Promise<RendererMatchesResponse>;
  readonly getMatchDetails: (request: MatchDetailsRequest) => Promise<MatchDetailsResponse>;
  readonly toggleMatchFavorite: (request: MatchFavoriteRequest) => Promise<MatchFavoriteResponse>;
  readonly revealReplay: (request: RevealReplayRequest) => Promise<void>;
  readonly syncReplays: (request: SyncReplaysRequest) => Promise<SyncReplaysResponse>;
  readonly onReplaySyncProgress: (listener: (progress: SyncReplaysProgress) => void) => () => void;
  readonly openLocalStorage: () => Promise<void>;
  readonly clearStats: () => Promise<ClearStatsResponse>;
  readonly rebuildStats: () => Promise<RebuildStatsResponse>;
  readonly startMonitoring: () => Promise<MonitoringStatus>;
  readonly stopMonitoring: () => Promise<MonitoringStatus>;
  readonly getMonitoringStatus: () => Promise<MonitoringStatus>;
  readonly startReplayWatcher: () => Promise<ReplayWatcherStatus>;
  readonly stopReplayWatcher: () => Promise<ReplayWatcherStatus>;
  readonly getReplayWatcherStatus: () => Promise<ReplayWatcherStatus>;
  readonly minimizeWindow: () => Promise<void>;
  readonly getWindowState?: () => Promise<WindowMode>;
  readonly toggleMaximizeWindow?: () => Promise<WindowMode>;
  readonly toggleFullscreenWindow?: () => Promise<WindowMode>;
  readonly closeWindow: () => Promise<void>;
  readonly setCompactWindow: (request: SetCompactWindowRequest) => Promise<void>;
  readonly showOverlay: () => Promise<void>;
  readonly hideOverlay: () => Promise<void>;
  readonly setOverlayPosition: (position: OverlayPosition) => Promise<void>;
  readonly setOverlayPlacementMode: (enabled: boolean) => Promise<void>;
  readonly onVoiceSpeak: (listener: (event: VoiceSpeakEvent) => void) => () => void;
  readonly listAvailableVoices: () => Promise<ListAvailableVoicesResponse>;
};

export type ListAvailableVoicesResponse = {
  readonly available: readonly string[];
};
