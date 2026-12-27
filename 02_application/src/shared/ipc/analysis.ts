import type { AppLanguage } from "../../domain/entities/app-settings.js";

export type ReplayStatus = {
  status: "empty" | "processing" | "ready" | "error";
  id?: string;
  matchId?: string | null;
  errorCode?: string;
  error?: string;
};
export type Bounds = { min_x: number; max_x: number; min_y: number; max_y: number };
export type Category = "army" | "worker" | "building" | "other" | "unknown";
export type ReplayPlayer = {
  pid: number; team: number; name: string; color: string | null;
  race?: "Terran" | "Zerg" | "Protoss" | null; result?: "win" | "loss" | null;
  human?: boolean | null; apm?: number | null; replay_mmr?: number | null;
  // Available locally even without a coach key. Excluded from model requests.
  opening_mechanics?: {
    estimate: number; active_windows: number; spaced_commands: number; groups: number; camera_commands: number;
  };
  region?: "US" | "EU" | "KR" | "CN" | null;
  trade?: { tick: number; lost: number; destroyed: number };
};
export type Location = { x: number | null; y: number | null };
export type Change = Location & {
  kind: "spawn" | "type" | "owner" | "ready" | "death" | "retire" | "upgrade";
  tag: number;
  tick: number;
  sequence: number;
  unit: string;
  owner_pid: number | null;
  team: number | null;
  ready: boolean;
  hallucination?: boolean;
  upgrade?: string;
  position_tick: number;
  category: Category;
};
export type Sample = {
  x: number; y: number; tick: number; sequence: number; tag: number; can_connect: boolean;
};
export type TargetSample = Omit<Sample, "sequence" | "can_connect"> & { owner_pid: number };
export type Economy = {
  tick: number; pid: number;
  minerals: number | null; gas: number | null; mineral_rate: number | null; gas_rate: number | null;
  lost_minerals?: number | null; lost_gas?: number | null;
  workers: number | null; used: number | null; cap: number | null;
};
export type Loss = Location & {
  tick: number; owner_pid: number; team: number; unit: string; tag: number; killer_pid: number;
};
export type Battle = Location & { id: number; start: number; end: number; losses: number[] };
export type ResourceLoss = { tick: number; team: number; minerals: number | null; gas: number | null };
// Half-open ticks, with elapsed + 1 retaining an unfinished order on the
// final frame. SC2 samples are alternating game loops and thousandths.
export type ProductionOrder = {
  pid: number;
  kind: "unit" | "upgrade" | "building";
  name: string;
  start: number;
  end: number;
  count: number;
  queued: boolean;
  samples?: number[];
};
export type ReplayData = {
  id: string;
  game_seconds: number;
  unscaled?: boolean;
  patch?: string | null;
  base_build?: number | null;
  blizzard_map?: boolean;
  elapsed_gameloops: number;
  map: string;
  players: ReplayPlayer[];
  teams: { label: string }[];
  events: Loss[];
  resource_timeline: ResourceLoss[];
  economy: Economy[];
  battles: Battle[];
  story: {
    tracker_revision?: number;
    production?: ProductionOrder[];
    bounds: Bounds | null;
    deposits: { x: number; y: number; kind: "minerals" | "gas" }[];
    events: Change[];
    targets: TargetSample[];
    movement: { status: string; fresh_ticks: number; samples: Sample[] };
  };
  map_background: {
    status: "ready"; image_sha256: string; bounds: Bounds; source_kind: "editor-export" | "minimap";
  } | { status: "unavailable" };
};

export type ProviderId = "openai" | "anthropic" | "gemini" | "kimi" | "qwen" | "openrouter";
export type KeyState = "empty" | "saved" | "locked";
export type CoachModel = {
  id: string; label: string; provider: ProviderId;
  input: number | null; cached: number | null; output: number | null;
};
export type UsagePeriod = "all" | "today" | "month";
export type Spending = {
  model: string; kind: "review" | "tags"; requests: number; metered: number;
  input: number; output: number; billedCount: number; billedUsd: number;
  estimatedCount: number; estimatedUsd: number;
};
export type KeyCheck = { spent?: number; month?: number | null; today?: number | null; limitRemaining?: number | null };
export type KeyStatus = {
  state: KeyState;
  providers: Record<ProviderId, KeyState>;
  tagModel: string | null;
  offline: boolean;
  model: string;
  models: CoachModel[];
  language: AppLanguage | null;
  skill: string;
};
// Read-only slices of the anonymised match input used by the local preview.
// Other match fields remain available in the expandable JSON view.
type ProductionSpan = {
  checked_through: string; seconds_with_any_active: number;
  longest_internal_gap?: [string, string];
};
type CoachOrders = {
  workers?: ProductionSpan;
  army?: ProductionSpan;
  cc_progress_stall?: { from: string; through: string };
};
type CoachSide = {
  spending?: {
    peak_used: number; approx_at_200_s: number; first_used_200?: string;
    first_drop_after_max?: { at: string; used: number; back_to_190: string | null };
    check_bank_with_room?: { from: string; through: string; min_minerals: number };
  };
  workers_active: (number | null)[];
  supply_used_cap?: ([number, number] | null)[];
  active_forces_mg?: [number | null, number | null][];
  income_mg_per_min?: [number | null, number | null][];
  army_ready?: number[];
  halls_grounded?: number[];
  supply_pressure?: { at_or_above_cap: number; samples_below_200_cap: number } | null;
};
type CoachScouting = {
  enemy_halls: { at_site_from: string; possible_first_sight: string | null; source?: string; source_hallucination?: boolean }[];
  small_group_windows: number;
  tech_possible_first_sight: Record<string, string>;
  tech_under_construction_at_sight?: Record<string, { start?: string; ready?: string; ended_unfinished?: string }>;
};
type CoachFightSide = {
  nearby_counts: [number, number, number];
  approached: number;
  moved_away: number;
};
type CoachZone = "own_main" | "own_expansion" | "enemy_main" | "enemy_expansion" | "forward";
type CoachSite = {
  start: string; type: string; zone?: CoachZone;
  before?: [string, number | null, number | null, number | null, number | null, number | null];
};
type CoachTiming = {
  early_field_arrivals?: [string, string][];
  completed_construction: (CoachSite & { ready: string })[];
  ended_unfinished?: (CoachSite & { ended: string })[];
};
type CoachTradeSample = {
  at: string; workers: [number | null, number | null]; force_value: [number | null, number | null];
};
type LevelUnavailable = { unavailable: "region" | "race" | "metadata" | "format" | "computer" | "short" };
// Locally measured. The model supplies neither the comparison nor its values.
export type CoachExecution = {
  phases: {
    from: string; through: string; workers_active: number | null; workers_lost: number;
    median_mineral_bank_s: number | null; at_cap: [number, number];
  }[];
  s68_comparison?: {
    // Recorded for the selected side, then race medians for Gold, Diamond, Master.
    live_workers_6m: [number, number, number, number];
    income_at?: string; income_mg_near_8m?: [number, number, number, number];
  };
};
type SkillSignals = {
  execution?: CoachExecution;
  apm: number | null; race: string; peak_workers: number | null; peak_income_mg_per_min: number | null;
  workers_killed: number; workers_lost: number; estimate_allowed?: boolean; at_cap_samples: [number, number];
  resource_trade?: { destroyed: number; lost: number; through: string };
  map_presence?: { forward_samples: number; three_plus_forward_samples: number; observed_samples: number; first_forward: string | null };
};
export type CoachLevels = LevelUnavailable | {
  season: number; format: string; region: string;
  method?: "mechanics-4m" | "team-ai";
  players: {
    pid: number; role: string; evidence: string; uncertainty: string;
    execution?: CoachExecution; estimate?: number;
    band?: { low: number; high: number; confidence: "low" | "moderate";
      league: "bronze" | "silver" | "gold" | "platinum" | "diamond" | "master" | null };
  }[];
};
// Seconds are suggested targets for practice. They are never replay links.
export type PracticeStep = { seconds: number; instruction: string };
export type PracticeBuild = {
  title: string; when: string;
  units: PracticeStep[]; buildings: PracticeStep[]; upgrades: PracticeStep[]; actions: PracticeStep[];
};
export type CoachOptimization = {
  variants?: PracticeBuild[]; // Absent from saved v2.3 reviews.
  plan: string; steps: { at: string; change: string; why: string }[]; checkpoint: string;
};
export type CoachPreviewData = {
  performance?: LevelUnavailable | {
    format: string; season?: number; players: Record<string, SkillSignals>;
    trade_windows?: { battle: number; from: string; to: string; your_loss: number; opponent_loss: number }[];
  };
  your_timing?: CoachTiming;
  opponent_timing?: CoachTiming;
  comparison: {
    at: string[]; you: CoachSide; opponents?: CoachSide[];
    opening_exchange?: { battle: number; before: CoachTradeSample | null; after: CoachTradeSample | null };
    sustained_deficit?: { from: string; through: string; samples: number; widest_supply_gap_at: string };
  };
  selected_engagements: {
    battle: number; from?: string; to?: string; first_loss_zone?: CoachZone;
    losses?: Partial<Record<"you" | "opponents", Record<string, number>>>;
  }[];
  position_summary?: {
    through: string;
    production_windows?: { you?: CoachOrders; opponent?: CoachOrders };
    scouting: { your_team: CoachScouting; opposing_team: CoachScouting };
    fights: { battle: number; at: [string, string, string]; your_team: CoachFightSide; opposing_team: CoachFightSide }[];
  };
};
export type CoachFundamentals = Record<"workers" | "production" | "bases" | "supply" | "scouting" | "composition", string>;
export type CoachMacro = Record<"workers" | "production" | "bases" | "supply" | "spending", {
  grade: "improve" | "strong" | "sound" | "unknown"; note: string;
}>;
export type CoachMoment = {
  at: string; battle: number; signal: "fix" | "keep" | "context";
  play: string; why: string; tip: string;
};
export type CoachReview = {
  summary: string;
  // Stored reviews keep their original structure across coach versions.
  macro?: CoachMacro;
  opening?: { impact: string; adjustment: string };
  optimization?: CoachOptimization;
  player_levels?: CoachLevels;
  opponent_edge?: string;
  your_edge?: string | null;
  outlook?: {
    state: "critical" | "behind" | "contested" | "ahead" | "unclear";
    at: string; verdict?: string; hold: string | null; risk: string | null;
  };
  fundamentals?: CoachFundamentals;
  decision?: string;
  advice: (CoachMoment | { battle: number; tip: string })[];
  drill: string;
};
export type CoachUsage = {
  input: number | null; output: number | null; total: number | null;
  cached: number | null; written: number | null; reasoning: number | null; estimatedUsd: number | null; billedUsd?: number | null;
};
export type CoachRun = {
  id: string; createdAt: string; model: string; skill: string;
  usage: CoachUsage | null; review: CoachReview | null; saved: boolean; tracked?: boolean;
  positionSummary?: boolean;
  trackerRevision?: number;
};
export type CacheTarget = "positions" | "coach" | "all";
type CacheVolume = { count: number; bytes: number };
export type AnalysisCache = {
  positions: CacheVolume & { active: boolean; percent: number; queued: number; automatic: boolean };
  coach: CacheVolume;
};
export type PositionStatus =
  | { status: "unavailable" | "idle" | "stopping" | "queued" | "ready" }
  | { status: "running"; percent: number }
  | { status: "error"; code: string; build?: number | null };

export type AnalysisBridge = {
  status(): Promise<ReplayStatus>;
  data(id: string): Promise<ReplayData>;
  choose(): Promise<ReplayStatus | null>;
  latest(): Promise<ReplayStatus>;
  prepare(matchId: string): Promise<ReplayStatus>;
  map(hash: string): Promise<ArrayBuffer>;
  cache(): Promise<AnalysisCache>;
  clearCache(target: CacheTarget): Promise<void>;
  positionStatus(id: string): Promise<PositionStatus>;
  refinePositions(id: string): Promise<PositionStatus>;
  cancelPositions(id: string): Promise<PositionStatus>;
  positions(id: string): Promise<ArrayBuffer>;
  onUpdate(listener: (status: ReplayStatus) => void): () => void;
  keyStatus(): Promise<KeyStatus>;
  saveKey(key: string, provider?: ProviderId): Promise<void>;
  removeKey(provider?: ProviderId): Promise<void>;
  checkKey(provider: ProviderId): Promise<KeyCheck>;
  refreshRouterModels(): Promise<number>;
  coachUsage(period: UsagePeriod): Promise<Spending[]>;
  saveCoachPreferences(model: string, language: AppLanguage, tagModel?: string | null): Promise<void>;
  coachHistory(id: string, pid: number, language: AppLanguage): Promise<CoachRun[]>;
  previewCoach(id: string, pid: number, language: AppLanguage, model: string): Promise<CoachPreviewData>;
  coach(id: string, pid: number, language: AppLanguage, model: string): Promise<CoachRun>;
};
