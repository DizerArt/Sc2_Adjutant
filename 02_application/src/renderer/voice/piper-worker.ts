import createPiperPhonemize from "@diffusionstudio/piper-wasm/build/piper_phonemize.js";
import * as ort from "onnxruntime-web/wasm";
import { PIPER_VOICE_IDS, voiceIdLanguage, type PiperVoiceId } from "../../domain/entities/voice-settings.js";
import type { SynthesizeRequest, SynthesizedAudio } from "../../domain/ports/voice-synthesis-port.js";
import { speechChunks, phonemeIds, type PhonemeMap } from "./speech-text.js";
import { applyAdjutantTone } from "./voice-tone.js";

export type VoiceJob = {
  id: number;
  models: string;
  wasm: string;
  voiceId: PiperVoiceId;
  request?: SynthesizeRequest;
  stream: boolean;
};
export type VoiceResult = { id: number; audio?: SynthesizedAudio; partial?: boolean; error?: string };

type ModelConfig = PhonemeMap & {
  audio: { sample_rate: number };
  espeak: { voice: string };
  inference: { noise_scale: number; length_scale: number; noise_w: number };
};
type Model = { voiceId: PiperVoiceId; config: ModelConfig; session: ort.InferenceSession };

// Keep only one model resident. The worker serializes inference and language
// changes so sessions cannot be released while a previous call is using one.
let model: Model | undefined;
let resources: { wasmBinary: Uint8Array; data: ArrayBuffer } | undefined;
let tasks = Promise.resolve();
const scope = self as unknown as {
  onmessage: (event: MessageEvent<VoiceJob>) => void;
  postMessage(message: VoiceResult, transfer?: Transferable[]): void;
};
scope.onmessage = ({ data: job }) => {
  tasks = tasks.then(async () => {
    try {
      await initialize(job.wasm);
      const current = await loadModel(job);
      const audio = job.request ? await synthesize(current, job.request, job) : undefined;
      scope.postMessage({ id: job.id, audio }, audio ? [audio.samples.buffer] : []);
    } catch (reason) {
      scope.postMessage({ id: job.id, error: reason instanceof Error ? reason.message : "Local speech failed" });
    }
  });
};

async function localResource(url: string) {
  const result = await fetch(url, { credentials: "omit", redirect: "error" });
  if (!result.ok) throw new Error("Missing local resource " + url.split("/").pop());
  return result;
}

async function initialize(wasm: string) {
  if (resources) return;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = wasm + "/";
  const [binary, data] = await Promise.all([".wasm", ".data"].map(async suffix =>
    (await localResource(wasm + "/piper_phonemize" + suffix)).arrayBuffer()
  ));
  resources = { wasmBinary: new Uint8Array(binary), data };
}

// The fixed-size Emscripten heap is not reclaimed between callMain calls.
// A single Latin nickname in Russian can exhaust it on the next sentence.
// Reuse the two local files and the ONNX session, but give each sentence
// its own short-lived phonemizer. Do not retain it in a callback or module.
async function pronounce(text: string, voice: string) {
  if (!resources) throw new Error("Missing speech data");
  const { wasmBinary, data } = resources;
  const tokens: string[] = [];
  const phonemizer = await createPiperPhonemize({
    wasmBinary,
    getPreloadedPackage: () => data,
    print(line) {
      const result = JSON.parse(line) as { phonemes: string[] };
      tokens.push(...result.phonemes);
    },
    printErr() { /* eSpeak may warn about unsupported symbols in nicknames. */ }
  });
  phonemizer.callMain(["-l", voice, "--input", JSON.stringify([{ text }]),
    "--espeak_data", "/espeak-ng-data"]);
  return tokens;
}

async function loadModel({ models, voiceId }: VoiceJob): Promise<Model> {
  if (model?.voiceId === voiceId) return model;
  if (!PIPER_VOICE_IDS.includes(voiceId)) throw new Error("Unknown Piper model");
  const base = models + "/" + voiceId + ".onnx";
  const config: ModelConfig = await (await localResource(base + ".json")).json();
  if (config.espeak?.voice?.split("-")[0] !== voiceIdLanguage(voiceId) ||
      !config.phoneme_id_map || !config.audio?.sample_rate) {
    throw new Error("Invalid configuration for " + voiceId);
  }
  if (model) {
    await model.session.release();
    model = undefined;
  }
  const weights = await (await localResource(base)).arrayBuffer();
  const session = await ort.InferenceSession.create(weights, { executionProviders: ["wasm"] });
  model = { voiceId, session, config };
  return model;
}

async function synthesize({ config, session, voiceId }: Model, request: SynthesizeRequest, job: VoiceJob): Promise<SynthesizedAudio> {
  if (voiceIdLanguage(voiceId) !== request.language) throw new Error("Speech language mismatch");
  const sampleRate = config.audio.sample_rate;
  const { noise_scale, length_scale, noise_w } = config.inference;
  const parts: Float32Array[] = [];
  const pause = Math.round(sampleRate * 0.125);
  let length = 0;
  const sentences = speechChunks(request.text, request.language);
  for (const [index, text] of sentences.entries()) {
    const phonemes = await pronounce(text, config.espeak.voice);
    if (!phonemes.length) continue;
    const ids = phonemeIds(phonemes, config);
    if (ids.length <= 3) continue;
    // Control duration inside the acoustic model. Resampling for speed would
    // also change the voice's pitch.
    const result = await session.run({
      input: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
      input_lengths: new ort.Tensor("int64", BigInt64Array.of(BigInt(ids.length)), [1]),
      scales: new ort.Tensor("float32", Float32Array.of(noise_scale, length_scale / request.speakingRate, noise_w), [3])
    });
    const output = result.output.data;
    if (!(output instanceof Float32Array) || !output.length) throw new Error("No voice samples");
    const part = trimAndLevel(output, sampleRate);
    result.output.dispose();
    if (job.stream && index < sentences.length - 1) {
      const samples = new Float32Array(part.length + pause);
      samples.set(applyAdjutantTone(part, sampleRate, request.adjutantMix));
      scope.postMessage({ id: job.id, partial: true, audio: { sampleRate, samples } }, [samples.buffer]);
      continue;
    }
    if (parts.length) length += pause;
    length += part.length;
    parts.push(part);
  }
  if (!length) throw new Error("No pronounceable text");
  const pcm = new Float32Array(length);
  let offset = 0;
  for (const part of parts) {
    pcm.set(part, offset);
    offset += part.length + pause;
  }
  return { samples: applyAdjutantTone(pcm, sampleRate, request.adjutantMix), sampleRate };
}

function trimAndLevel(data: Float32Array, rate: number): Float32Array {
  let peak = 0;
  for (const value of data) peak = Math.max(peak, Math.abs(value));
  if (!Number.isFinite(peak) || peak < 0.0001) throw new Error("Invalid voice samples");
  const threshold = peak * 0.005;
  let start = 0, end = data.length;
  while (Math.abs(data[start]) < threshold) start++;
  while (Math.abs(data[end - 1]) < threshold) end--;
  const samples = data.slice(Math.max(0, start - Math.round(rate * 0.025)), end + Math.round(rate * 0.06));
  const gain = Math.min(7, 0.89 / peak);
  const fade = Math.round(rate * 0.004);
  for (let i = 0; i < samples.length; i++) {
    samples[i] *= gain * Math.min(1, i / fade, (samples.length - i - 1) / fade);
  }
  return samples;
}
