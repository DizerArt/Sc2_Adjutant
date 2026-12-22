import { styleLabel } from "../components/style-tags.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import {
  speechLanguage,
  voiceForLanguage,
  voiceIdLanguage,
  type PiperVoiceId,
  type VoiceSettings
} from "../../domain/entities/voice-settings.js";
import type { Race } from "../../domain/value-objects/race.js";
import type {
  SynthesizedAudio,
  VoiceSynthesisPort
} from "../../domain/ports/voice-synthesis-port.js";
import type { AudioPriority, VoiceAudioPlayer } from "./audio-player.js";
import type { TranslationKey, Translator } from "../i18n.js";

export type OpponentSpeechData = {
  readonly nickname: string;
  readonly race: Race;
  readonly mmr?: number;
  readonly encounters: number;
  readonly wins: number;
  readonly losses: number;
  readonly strategyTags: readonly string[];
  readonly notes: readonly string[];
};

export type MatchSpeechData = {
  readonly result: "win" | "loss" | "unknown";
  readonly durationSeconds?: number;
  readonly opponentRace: Race;
};

export type NarratorDependencies = {
  readonly tts: VoiceSynthesisPort;
  readonly player: VoiceAudioPlayer;
  readonly getSettings: () => VoiceSettings;
  readonly getUiLanguage: () => AppLanguage;
  readonly getTranslator: (language: AppLanguage) => Translator;
};

const TOP_STRATEGY_TAGS = 3;
const TOP_NOTES = 2;

export class VoiceNarratorService {
  private generation = 0;
  private interruptible = 0;
  private protectedRequests = 0;

  constructor(private readonly deps: NarratorDependencies) {}

  async announceLaunch(): Promise<void> {
    const settings = this.deps.getSettings();
    if (!settings.enabled || settings.provider === "off" || !settings.announceOnLaunch) {
      return;
    }
    const language = this.resolveSpeechLanguage();
    const translate = this.deps.getTranslator(language);
    await this.speak(translate("voice.speech.launch"), language, "protected");
  }

  async announceOpponentCard(data: OpponentSpeechData): Promise<void> {
    const settings = this.deps.getSettings();
    if (!settings.enabled || settings.provider === "off" || !settings.announceOpponentCard) {
      return;
    }
    await this.speakOpponentCard(data);
  }

  private async speakOpponentCard(data: OpponentSpeechData): Promise<void> {
    const language = this.resolveSpeechLanguage();
    const translate = this.deps.getTranslator(language);

    // New opponent preempts only interruptable tails — protected heads still play.
    const card = this.preempt();
    const generation = this.generation;

    const headTemplateKey: TranslationKey = Number.isFinite(data.mmr)
      ? "voice.speech.opponentHead"
      : "voice.speech.opponentHeadNoMmr";
    const head = interpolate(translate(headTemplateKey), {
      nickname: this.spellOutNickname(data.nickname, language),
      race: translate(`voice.speech.race.${data.race}` as TranslationKey),
      mmr: data.mmr !== undefined ? String(Math.round(data.mmr)) : ""
    });
    await this.speak(head, language, "protected");

    if (generation !== this.generation || card !== this.interruptible) return;
    if (data.encounters === 0) {
      await this.speak(translate("voice.speech.opponentFirstMeeting"), language, "interruptable");
      return;
    }

    const winrate = computeWinratePercent(data.wins, data.losses);
    const style = data.strategyTags.slice(0, TOP_STRATEGY_TAGS).map(tag => styleLabel(tag, language)).join(", ").trim();
    const notes = data.notes.slice(0, TOP_NOTES).join(". ").trim();
    const styleSpoken = style ? interpolate(translate("voice.speech.opponentStyle"), { tags: style }) : "";

    const tailTemplateKey: TranslationKey = notes
      ? "voice.speech.opponentTailFull"
      : "voice.speech.opponentTailNoNotes";

    const tail = interpolate(translate(tailTemplateKey), {
      encounters: String(data.encounters),
      winrate: String(winrate),
      style: styleSpoken,
      notes
    });
    await this.speak(tail, language, "interruptable");
  }

  async announceMatchSummary(data: MatchSpeechData): Promise<void> {
    const settings = this.deps.getSettings();
    if (!settings.enabled || settings.provider === "off" || !settings.announceMatchSummary) {
      return;
    }
    const language = this.resolveSpeechLanguage();
    const translate = this.deps.getTranslator(language);

    const duration = formatDuration(data.durationSeconds, language, translate);
    const key: TranslationKey =
      data.result === "win"
        ? "voice.speech.matchVictory"
        : data.result === "loss"
          ? "voice.speech.matchDefeat"
          : "voice.speech.matchUnknown";
    await this.speak(interpolate(translate(key), { duration }), language, "interruptable");
  }

  async announceTestPhrase(language: AppLanguage, kind: "greeting" | "opponent"): Promise<void> {
    const translate = this.deps.getTranslator(language);
    const key: TranslationKey =
      kind === "greeting" ? "voice.speech.test.greeting" : "voice.speech.test.opponent";
    await this.speak(translate(key), language, "protected");
  }

  // Test voices without altering the saved language or enabling live alerts.
  async previewPhrase(params: {
    readonly voiceId: PiperVoiceId;
    readonly volume: number;
    readonly speakingRate: number;
    readonly adjutantMix: number;
    readonly kind: "greeting" | "opponent" | "custom";
    readonly text?: string;
  }): Promise<void> {
    const language = voiceIdLanguage(params.voiceId);
    const translate = this.deps.getTranslator(language);
    const text = params.kind === "custom" ? params.text?.trim().slice(0, 320)
      : translate(params.kind === "greeting" ? "voice.speech.test.greeting" : "voice.speech.test.opponent");
    if (!text) return;
    this.preempt();
    this.deps.player.prepare?.();
    await this.speak(text, language, "interruptable", params);
  }

  async previewOpponentCard(data: OpponentSpeechData): Promise<void> {
    // The global switch controls automatic events only. An explicit click
    // should use the saved voices, including in an otherwise silent profile.
    this.deps.player.prepare?.();
    await this.speakOpponentCard(data);
  }

  stopAll(): void {
    this.generation++;
    this.deps.player.stopAll();
    const { kind } = this.deps.tts.getStatus();
    if (kind === "synthesizing" || kind === "loading") this.deps.tts.release?.();
  }

  private preempt(): number {
    this.interruptible++;
    this.deps.player.preemptInterruptable();
    // Discard pending inference as well as buffered audio. A new preview or
    // opponent should not wait for a long, obsolete note to finish rendering.
    if (!this.protectedRequests && this.deps.tts.getStatus().kind === "synthesizing") {
      this.deps.tts.release?.();
    }
    return this.interruptible;
  }

  private resolveSpeechLanguage(): AppLanguage {
    return speechLanguage(this.deps.getSettings(), this.deps.getUiLanguage());
  }

  private async speak(
    text: string, language: AppLanguage, priority: AudioPriority,
    preview?: Pick<VoiceSettings, "volume" | "speakingRate" | "adjutantMix"> & { voiceId: PiperVoiceId }
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const settings = preview ?? this.deps.getSettings();
    const voiceId = preview?.voiceId ?? voiceForLanguage(this.deps.getSettings(), language);
    const generation = this.generation;
    const segment = this.interruptible;
    const current = () => generation === this.generation &&
      (priority === "protected" || segment === this.interruptible);
    const play = (audio: SynthesizedAudio) => {
      if (current()) this.deps.player.enqueue(audio, { priority, volume: settings.volume, playbackRate: 1 });
    };
    if (priority === "protected") this.protectedRequests++;
    try {
      const audio = await this.deps.tts.synthesize({
        text: trimmed,
        language,
        voiceId,
        speakingRate: settings.speakingRate,
        adjutantMix: settings.adjutantMix
      }, play);
      play(audio);
    } catch (error) {
      if (current()) console.error("[VoiceNarrator] synthesize failed:", error);
    } finally {
      if (priority === "protected") this.protectedRequests--;
    }
  }

  /**
   * Some nicknames contain symbols that confuse TTS (barcodes, mixed casing).
   * Light pre-processing: collapse repeats of `I` / `l` / `|` since most
   * barcode names tile those characters at the start. We let the engine read
   * the rest unmodified.
   */
  private spellOutNickname(nickname: string, language: AppLanguage): string {
    return nickname.replace(/([Il|])\1{2,}/g, (match) => {
      const symbol = match[0] === "|"
        ? { en: "vertical bar", de: "senkrechter Strich", ru: "вертикальная черта" }[language]
        : match[0];
      if (language === "de") return `${symbol}, ${match.length} Mal`;
      return language === "ru" ? `${symbol}, ${match.length} раз` : `${symbol} ${match.length} times`;
    });
  }
}

function computeWinratePercent(wins: number, losses: number): number {
  const total = wins + losses;
  if (total === 0) {
    return 0;
  }
  return Math.round((wins / total) * 100);
}

function formatDuration(seconds: number | undefined, language: AppLanguage, translate: Translator): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) {
    return translate("voice.speech.duration.unknown");
  }
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  const say = (n: number, unit: "minute" | "second") => {
    if (language === "de" && n === 1) return unit === "minute" ? "eine Minute" : "eine Sekunde";
    return new Intl.NumberFormat(language, {
      style: "unit", unit, unitDisplay: "long", useGrouping: false,
    }).format(n);
  };
  if (!minutes) return say(remaining, "second");
  if (!remaining) return say(minutes, "minute");
  return new Intl.ListFormat(language, { type: "conjunction" })
    .format([say(minutes, "minute"), say(remaining, "second")]);
}

function interpolate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => values[key] ?? "");
}
