import type { AppLanguage } from "./app-settings.js";

export type VoiceProvider = "piper" | "off";
export type VoiceLanguageMode = "auto" | AppLanguage;

export const EN_VOICES = ["en_US-amy-medium", "en_US-glados"] as const;
export const RU_VOICES = ["ru_RU-natasha-medium", "ru_RU-irina-medium"] as const;
export const DE_VOICES = ["de_DE-kerstin-medium"] as const;
export const PIPER_VOICE_IDS = [...EN_VOICES, ...RU_VOICES, ...DE_VOICES] as const;
export type GermanVoiceId = (typeof DE_VOICES)[number];
export type EnglishVoiceId = (typeof EN_VOICES)[number];
export type RussianVoiceId = (typeof RU_VOICES)[number];
export type PiperVoiceId = (typeof PIPER_VOICE_IDS)[number];

export type VoiceSettings = {
  readonly enabled: boolean;
  readonly provider: VoiceProvider;
  readonly languageMode: VoiceLanguageMode;
  readonly voiceEn: EnglishVoiceId;
  readonly voiceDe: GermanVoiceId;
  readonly voiceRu: RussianVoiceId;
  /** Zero leaves the speaker's natural timbre intact. */
  readonly adjutantMix: number;
  readonly volume: number;
  readonly speakingRate: number;
  readonly announceOnLaunch: boolean;
  readonly announceOpponentCard: boolean;
  readonly announceMatchSummary: boolean;
};

export const DEFAULT_VOICE_EN: EnglishVoiceId = "en_US-amy-medium";
export const DEFAULT_VOICE_DE: GermanVoiceId = "de_DE-kerstin-medium";
export const DEFAULT_VOICE_RU: RussianVoiceId = "ru_RU-natasha-medium";
export const DEFAULT_ADJUTANT_MIX = 0.7;

export const VOICE_VOLUME_MIN = 0;
export const VOICE_VOLUME_MAX = 1;
export const VOICE_RATE_MIN = 0.5;
export const VOICE_RATE_MAX = 2;

export function defaultVoiceSettings(): VoiceSettings {
  return {
    enabled: false,
    provider: "piper",
    languageMode: "auto",
    voiceEn: DEFAULT_VOICE_EN,
    voiceRu: DEFAULT_VOICE_RU,
    voiceDe: DEFAULT_VOICE_DE,
    adjutantMix: DEFAULT_ADJUTANT_MIX,
    volume: 0.7,
    speakingRate: 1,
    announceOnLaunch: true,
    announceOpponentCard: true,
    announceMatchSummary: false
  };
}

export function normalizeVoiceProvider(value: unknown): VoiceProvider {
  return value === "off" ? "off" : "piper";
}

export function normalizePiperVoiceId(value: unknown, fallback: GermanVoiceId): GermanVoiceId;
export function normalizePiperVoiceId(value: unknown, fallback: RussianVoiceId): RussianVoiceId;
export function normalizePiperVoiceId(value: unknown, fallback: EnglishVoiceId): EnglishVoiceId;
export function normalizePiperVoiceId(value: unknown, fallback: PiperVoiceId): PiperVoiceId {
  const choices: readonly string[] = { ru: RU_VOICES, en: EN_VOICES, de: DE_VOICES }[voiceIdLanguage(fallback)];
  return typeof value === "string" && choices.includes(value) ? value as PiperVoiceId : fallback;
}

export function speechLanguage(settings: VoiceSettings, ui: AppLanguage): AppLanguage {
  return settings.languageMode === "auto" ? ui : settings.languageMode;
}

export function voiceForLanguage(settings: VoiceSettings, language: AppLanguage): PiperVoiceId {
  return { en: settings.voiceEn, ru: settings.voiceRu, de: settings.voiceDe }[language];
}

export function normalizeVolume(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return defaultVoiceSettings().volume;
  }
  return clamp(value, VOICE_VOLUME_MIN, VOICE_VOLUME_MAX);
}

export function normalizeSpeakingRate(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 1;
  }
  return clamp(value, VOICE_RATE_MIN, VOICE_RATE_MAX);
}

export function normalizeVoiceSettings(
  input: Partial<VoiceSettings> | undefined,
  defaults: VoiceSettings = defaultVoiceSettings()
): VoiceSettings {
  if (!input) {
    return defaults;
  }

  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : defaults.enabled,
    provider: normalizeVoiceProvider(input.provider ?? defaults.provider),
    languageMode: input.languageMode === "de" || input.languageMode === "en" || input.languageMode === "ru" || input.languageMode === "auto"
      ? input.languageMode : defaults.languageMode,
    voiceEn: normalizePiperVoiceId(input.voiceEn, defaults.voiceEn),
    voiceRu: normalizePiperVoiceId(input.voiceRu, defaults.voiceRu),
    voiceDe: normalizePiperVoiceId(input.voiceDe, defaults.voiceDe),
    adjutantMix: typeof input.adjutantMix === "number" && Number.isFinite(input.adjutantMix)
      ? clamp(input.adjutantMix, 0, 1) : defaults.adjutantMix,
    volume: normalizeVolume(input.volume ?? defaults.volume),
    speakingRate: normalizeSpeakingRate(input.speakingRate ?? defaults.speakingRate),
    announceOnLaunch:
      typeof input.announceOnLaunch === "boolean" ? input.announceOnLaunch : defaults.announceOnLaunch,
    announceOpponentCard:
      typeof input.announceOpponentCard === "boolean"
        ? input.announceOpponentCard
        : defaults.announceOpponentCard,
    announceMatchSummary:
      typeof input.announceMatchSummary === "boolean"
        ? input.announceMatchSummary
        : defaults.announceMatchSummary
  };
}

export function voiceIdLanguage(voiceId: PiperVoiceId): AppLanguage {
  return voiceId.startsWith("de_") ? "de" : voiceId.startsWith("ru_") ? "ru" : "en";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
