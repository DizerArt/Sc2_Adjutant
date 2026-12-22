import type { AppLanguage } from "../entities/app-settings.js";
import type { PiperVoiceId } from "../entities/voice-settings.js";

export type SynthesizeRequest = {
  readonly text: string;
  readonly language: AppLanguage;
  readonly voiceId: PiperVoiceId;
  readonly speakingRate: number;
  readonly adjutantMix: number;
};

export type SynthesizedAudio = {
  readonly samples: Float32Array;
  readonly sampleRate: number;
};

export type VoiceRuntimeStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" | "synthesizing"; readonly voiceId: PiperVoiceId }
  | { readonly kind: "ready"; readonly loadedVoices: readonly PiperVoiceId[] }
  | { readonly kind: "error"; readonly message: string };

export interface VoiceSynthesisPort {
  getStatus(): VoiceRuntimeStatus;
  release?(): void;
  warmup(voiceId: PiperVoiceId): Promise<void>;
  /** With a listener, stream completed sentences and return the final one. */
  synthesize(request: SynthesizeRequest, onPart?: (part: SynthesizedAudio) => void): Promise<SynthesizedAudio>;
}
