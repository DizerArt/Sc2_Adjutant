import { describe, expect, it, vi } from "vitest";
import { VoiceAudioPlayer } from "../../../src/renderer/voice/audio-player.js";
import { phonemeIds, speechChunks } from "../../../src/renderer/voice/speech-text.js";
import { applyAdjutantTone } from "../../../src/renderer/voice/voice-tone.js";

describe("local speech preparation", () => {
  it("keeps nicknames intact and expands isolated abbreviations in the spoken language", () => {
    expect(speechChunks("  Nova. SC2, ММР 4250! SCV\nи АПМ. SCVPro ЗММР ММРчик   ", "ru")).toEqual([
      "Nova.", "Старкрафт два, эм эм эр 4250!", "эс си ви и эй пи эм.", "SCVPro ЗММР ММРчик"
    ]);
    expect(speechChunks("mmr. APM 100! scv sc2", "en")).toEqual(["M M R.", "A P M 100!", "S C V StarCraft two"]);
    expect(speechChunks("  …   ⚠ ", "ru")).toEqual([]);
  });

  it("bounds each inference without splitting a surrogate pair", () => {
    const text = "Terran " + "x".repeat(15) + "🚀" + "A".repeat(164);
    const parts = speechChunks(text, "en", 16);
    expect(parts.every(part => part.length <= 16 && !/[\uD800-\uDFFF]/u.test(part))).toBe(true);
    expect(parts.join("").replaceAll(" ", "")).toEqual(text.replaceAll(" ", ""));
    expect(() => speechChunks(text, "ru", 1)).toThrow(RangeError);
  });

  it("uses the chosen model's IPA IDs including diphthongs and multi-ID entries", () => {
    const config = { phoneme_id_map: { "^": [1], "_": [0], "$": [2], a: [5], ɪ: [6], aɪ: [8], t: [9, 10] } };
    expect(phonemeIds(["a", "ɪ", "?", "t"], config)).toEqual([1, 0, 5, 0, 6, 0, 9, 10, 0, 2]);
    expect(phonemeIds(["a", "ɪ", "a"], { ...config, vowel_clusters: [["a", "ɪ"]] }))
      .toEqual([1, 0, 8, 0, 5, 0, 2]);
  });
});

describe("Adjutant voice effect", () => {
  it("bypasses clean audio and preserves silence", () => {
    const pcm = new Float32Array(4000);
    expect(applyAdjutantTone(pcm, 22050, 0)).toBe(pcm);
    expect(applyAdjutantTone(pcm, 22050, 1).every(value => value === 0)).toBe(true);
  });

  it.each([16000, 22050, 48000])("keeps the duration and peak within bounds at %i Hz", rate => {
    const input = Float32Array.from({ length: rate / 4 }, (_, i) => Math.sin(2 * Math.PI * i * 230 / rate));
    const copy = input.slice();
    const out = applyAdjutantTone(input, rate, 0.7);
    expect(input.every((v, i) => v === copy[i])).toBe(true);
    expect(out).toHaveLength(input.length);
    expect(out.every(v => Number.isFinite(v) && Math.abs(v) <= 0.960001)).toBe(true);
    expect(out.some((v, i) => Math.abs(v - input[i]) > 0.05)).toBe(true);
  });
});

it("does not play stale audio after Stop while the audio device is still resuming", async () => {
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const context = { state: "suspended", resume: () => waiting, createBuffer: vi.fn() };
  const player = new VoiceAudioPlayer(context as unknown as AudioContext);
  player.enqueue({ samples: Float32Array.of(0.5), sampleRate: 22050 },
    { priority: "interruptable", volume: 0.7, playbackRate: 1 });
  player.stopAll();
  resume();
  await waiting;
  expect(context.createBuffer).not.toHaveBeenCalled();
});
