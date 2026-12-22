import { describe, expect, it, vi } from "vitest";
import type { AppLanguage } from "../../../src/domain/entities/app-settings.js";
import {
  defaultVoiceSettings,
  type VoiceSettings
} from "../../../src/domain/entities/voice-settings.js";
import type {
  SynthesizeRequest,
  SynthesizedAudio,
  VoiceSynthesisPort,
  VoiceRuntimeStatus
} from "../../../src/domain/ports/voice-synthesis-port.js";
import type { AudioPriority, VoiceAudioPlayer } from "../../../src/renderer/voice/audio-player.js";
import { VoiceNarratorService } from "../../../src/renderer/voice/voice-narrator-service.js";
import { createTranslator } from "../../../src/renderer/i18n.js";

class RecordingTts implements VoiceSynthesisPort {
  readonly calls: SynthesizeRequest[] = [];
  getStatus(): VoiceRuntimeStatus {
    return { kind: "idle" };
  }
  async warmup(): Promise<void> {}
  async synthesize(request: SynthesizeRequest): Promise<SynthesizedAudio> {
    this.calls.push(request);
    return { samples: new Float32Array([0.1, -0.1]), sampleRate: 22050 };
  }
}

class RecordingPlayer {
  readonly enqueued: Array<{ priority: AudioPriority }> = [];
  preemptInterruptableCalls = 0;

  enqueue(_audio: SynthesizedAudio, options: { priority: AudioPriority }): number {
    this.enqueued.push({ priority: options.priority });
    return this.enqueued.length;
  }
  preemptInterruptable(): void {
    this.preemptInterruptableCalls += 1;
  }
  stopAll(): void {}
}

function makeNarrator(overrides: Partial<VoiceSettings> = {}, language: AppLanguage = "en") {
  const tts = new RecordingTts();
  const player = new RecordingPlayer();
  const settings: VoiceSettings = { ...defaultVoiceSettings(), enabled: true, ...overrides };
  const narrator = new VoiceNarratorService({
    tts,
    player: player as unknown as VoiceAudioPlayer,
    getSettings: () => settings,
    getUiLanguage: () => language,
    getTranslator: (requestedLanguage) => createTranslator(requestedLanguage)
  });
  return { narrator, tts, player };
}

describe("VoiceNarratorService", () => {
  it("uses the chosen German voice and reads localized suggestions without speaking catalog ids", async () => {
    const { narrator, tts } = makeNarrator({ languageMode: "de" }, "ru");
    await narrator.announceOpponentCard({
      nickname: "Nova", race: "Terran", mmr: 4200, encounters: 2, wins: 1, losses: 1,
      notes: [], strategyTags: ["@fastThird", "Makro"]
    });
    expect(tts.calls).toHaveLength(2);
    expect(tts.calls.every(call => call.language === "de" && call.voiceId === "de_DE-kerstin-medium")).toBe(true);
    expect(tts.calls[0].text).toContain("Terraner");
    expect(tts.calls[1].text).toContain("Frühe Dritte");
    expect(tts.calls[1].text).not.toContain("@");
    const auto = makeNarrator({}, "de");
    await auto.narrator.announceLaunch();
    expect(auto.tts.calls[0].voiceId).toBe("de_DE-kerstin-medium");
  });

  it("follows a Russian interface for launch, live card and user notes", async () => {
    const { narrator, tts } = makeNarrator({}, "ru");
    await narrator.announceLaunch();
    await narrator.announceOpponentCard({
      nickname: "Nova", race: "Zerg", mmr: 4350, encounters: 3, wins: 1, losses: 2,
      notes: ["Два газа"], strategyTags: ["Макро"]
    });
    expect(tts.calls).toHaveLength(3);
    expect(tts.calls.every(call => call.language === "ru" && call.voiceId === "ru_RU-natasha-medium")).toBe(true);
    expect(tts.calls[0].text).toContain("Адъютант");
    expect(tts.calls[1].text).toMatch(/Nova.*Зерг.*4350/i);
    expect(tts.calls[2].text).toContain("Два газа");
  });

  it("uses the chosen Russian model on an English interface", async () => {
    const { narrator, tts } = makeNarrator({ languageMode: "ru", voiceRu: "ru_RU-irina-medium", adjutantMix: 0 }, "en");
    await narrator.announceLaunch();
    expect(tts.calls[0]).toMatchObject({ language: "ru", voiceId: "ru_RU-irina-medium", adjutantMix: 0 });
  });

  it("stays silent while disabled", async () => {
    const { narrator, tts } = makeNarrator({ enabled: false });
    await narrator.announceLaunch();
    await narrator.announceOpponentCard({
      nickname: "X",
      race: "Terran",
      encounters: 1,
      wins: 1,
      losses: 0,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls.length).toBe(0);
  });

  it("speaks greeting in English even when UI language is Russian", async () => {
    const { narrator, tts } = makeNarrator({ languageMode: "en", voiceEn: "en_US-glados" }, "ru");
    await narrator.announceLaunch();
    expect(tts.calls.length).toBe(1);
    expect(tts.calls[0].language).toBe("en");
    expect(tts.calls[0].voiceId).toBe("en_US-glados");
    expect(tts.calls[0].text).toMatch(/commander/i);
  });

  it("emits opponent HEAD as protected and TAIL as interruptable", async () => {
    const { narrator, tts, player } = makeNarrator();
    await narrator.announceOpponentCard({
      nickname: "Aggressor",
      race: "Zerg",
      mmr: 4250,
      encounters: 5,
      wins: 3,
      losses: 2,
      strategyTags: ["cheese", "macro"],
      notes: ["watches reps"]
    });
    expect(tts.calls.length).toBe(2);
    expect(player.enqueued.map((item) => item.priority)).toEqual([
      "protected",
      "interruptable"
    ]);
    expect(player.preemptInterruptableCalls).toBe(1);
    expect(tts.calls[0].text).toMatch(/Aggressor/);
    expect(tts.calls[1].text).toMatch(/Win rate/i);
  });

  it("uses NoMmr template when MMR is missing", async () => {
    const { narrator, tts } = makeNarrator();
    await narrator.announceOpponentCard({
      nickname: "Mystery",
      race: "Protoss",
      encounters: 1,
      wins: 0,
      losses: 1,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls[0].text).not.toMatch(/MMR/);
  });

  it("spells barcode nickname repeats in English", async () => {
    const { narrator, tts } = makeNarrator();
    await narrator.announceOpponentCard({
      nickname: "||||||||||",
      race: "Protoss",
      encounters: 1,
      wins: 1,
      losses: 0,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls[0].text).toContain("vertical bar 10 times");
  });

  it("speaks first encounter line on zero encounters and skips tail", async () => {
    const { narrator, tts } = makeNarrator();
    await narrator.announceOpponentCard({
      nickname: "Newbie",
      race: "Random",
      encounters: 0,
      wins: 0,
      losses: 0,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls.length).toBe(2);
    expect(tts.calls[1].text).toMatch(/first encounter/i);
  });

  it("respects per-event toggles", async () => {
    const { narrator, tts } = makeNarrator({
      announceOnLaunch: false,
      announceOpponentCard: true,
      announceMatchSummary: false
    });
    await narrator.announceLaunch();
    await narrator.announceMatchSummary({
      result: "win",
      durationSeconds: 120,
      opponentRace: "Terran"
    });
    expect(tts.calls.length).toBe(0);
    await narrator.announceOpponentCard({
      nickname: "X",
      race: "Terran",
      encounters: 2,
      wins: 1,
      losses: 1,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls.length).toBe(2);
  });

  it("speaks Victory / Defeat for match summary", async () => {
    const { narrator, tts } = makeNarrator({ announceMatchSummary: true });
    await narrator.announceMatchSummary({
      result: "win",
      durationSeconds: 605,
      opponentRace: "Terran"
    });
    await narrator.announceMatchSummary({
      result: "loss",
      durationSeconds: 60,
      opponentRace: "Zerg"
    });
    expect(tts.calls[0].text).toMatch(/Victory/i);
    expect(tts.calls[1].text).toMatch(/Defeat/i);
  });

  it.each([
    ["de", 61, "eine Minute und eine Sekunde"],
    ["de", 125, "2 Minuten und 5 Sekunden"],
    ["en", 61, "1 minute and 1 second"],
    ["ru", 1261, "21 минута и 1 секунда"],
  ] as const)("reads match duration in %s with the right units for %i seconds", async (language, durationSeconds, text) => {
    const { narrator, tts } = makeNarrator({ announceMatchSummary: true, languageMode: language });
    await narrator.announceMatchSummary({ result: "win", durationSeconds, opponentRace: "Terran" });
    expect(tts.calls[0].text).toContain(text);
  });

  it("preview phrase uses explicit English voice parameters", async () => {
    const { narrator, tts, player } = makeNarrator();
    await narrator.previewPhrase({
      adjutantMix: 0.5,
      voiceId: "en_US-amy-medium",
      volume: 0.4,
      speakingRate: 1.2,
      kind: "opponent"
    });
    expect(player.preemptInterruptableCalls).toBe(1);
    expect(tts.calls[0].language).toBe("en");
    expect(tts.calls[0].voiceId).toBe("en_US-amy-medium");
  });

  it("previews custom text while automatic announcements are off", async () => {
    const { narrator, tts } = makeNarrator({ enabled: false });
    await narrator.previewPhrase({
      voiceId: "ru_RU-irina-medium", volume: 0.5, speakingRate: 1.15,
      adjutantMix: 0.75, kind: "custom", text: "  Третья база.  "
    });
    expect(tts.calls[0]).toMatchObject({
      text: "Третья база.", voiceId: "ru_RU-irina-medium", language: "ru", adjutantMix: 0.75, speakingRate: 1.15
    });
    await narrator.announceLaunch();
    expect(tts.calls).toHaveLength(1);
  });

  it("does not play a late result after Stop or after another preview", async () => {
    const { narrator, player } = makeNarrator();
    const params = { voiceId: "ru_RU-natasha-medium", volume: 0.4, adjutantMix: 0.6,
      speakingRate: 1, kind: "greeting" } as const;
    const pending = narrator.previewPhrase(params);
    narrator.stopAll();
    await pending;
    expect(player.enqueued).toHaveLength(0);
    await Promise.all([narrator.previewPhrase(params), narrator.previewPhrase(params)]);
    expect(player.enqueued).toHaveLength(1);
  });

  it("manual opponent card preview bypasses event toggle but keeps English speech", async () => {
    const { narrator, tts } = makeNarrator({ enabled: false, announceOpponentCard: false });
    await narrator.previewOpponentCard({
      nickname: "Preview",
      race: "Terran",
      mmr: 4000,
      encounters: 1,
      wins: 1,
      losses: 0,
      strategyTags: [],
      notes: []
    });
    expect(tts.calls[0].language).toBe("en");
    expect(tts.calls[0].text).toMatch(/Preview/);
  });

  it("cancels model warmup on explicit Stop", () => {
    const { narrator, tts } = makeNarrator();
    const release = vi.fn();
    Object.assign(tts, { release, getStatus: () => ({ kind: "loading" }) });
    narrator.stopAll();
    expect(release).toHaveBeenCalledOnce();
  });

  it("cancels obsolete preview inference, but never cancels a protected announcement", async () => {
    const { narrator, player, tts } = makeNarrator();
    const release = vi.fn();
    const params = {
      voiceId: "en_US-amy-medium" as const, volume: 1, speakingRate: 1, adjutantMix: 0.7,
      kind: "custom" as const, text: "Commander"
    };
    Object.assign(tts, { release });
    const first = narrator.previewPhrase(params);
    vi.spyOn(tts, "getStatus").mockReturnValue({ kind: "synthesizing", voiceId: params.voiceId });
    const replacement = narrator.previewPhrase(params);
    await Promise.all([first, replacement]);
    expect(release).toHaveBeenCalledOnce();
    expect(player.enqueued).toHaveLength(1);
    const launch = narrator.announceLaunch();
    await Promise.all([launch, narrator.previewPhrase(params)]);
    expect(release).toHaveBeenCalledOnce();
    expect(player.enqueued.map(q => q.priority)).toEqual(["interruptable", "protected", "interruptable"]);
  });

  it("swallows synthesize failure without crashing the queue", async () => {
    const { player } = makeNarrator();
    const failingTts = {
      getStatus: () => ({ kind: "idle" }) as const,
      warmup: vi.fn().mockResolvedValue(undefined),
      synthesize: vi.fn().mockRejectedValue(new Error("boom"))
    };
    const broken = new VoiceNarratorService({
      tts: failingTts as unknown as VoiceSynthesisPort,
      player: player as unknown as VoiceAudioPlayer,
      getSettings: () => ({ ...defaultVoiceSettings(), enabled: true }),
      getUiLanguage: () => "ru",
      getTranslator: (lang) => createTranslator(lang)
    });
    await expect(broken.announceLaunch()).resolves.toBeUndefined();
    expect(player.enqueued.length).toBe(0);
  });
});
