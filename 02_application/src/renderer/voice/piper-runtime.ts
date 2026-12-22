import type { PiperVoiceId } from "../../domain/entities/voice-settings.js";
import type {
  SynthesizeRequest, SynthesizedAudio, VoiceRuntimeStatus, VoiceSynthesisPort
} from "../../domain/ports/voice-synthesis-port.js";
import { voiceResourceBase } from "../platform/resources.js";
import type { VoiceJob, VoiceResult } from "./piper-worker.js";

type Pending = {
  voiceId: PiperVoiceId;
  onPart?: (part: SynthesizedAudio) => void;
  resolve: (audio?: SynthesizedAudio) => void;
  reject: (error: Error) => void;
  timeout: number;
};
type StatusListener = (status: VoiceRuntimeStatus) => void;

/** Model bytes stay in the local worker. Only the resulting mono PCM comes back. */
export class PiperRuntime implements VoiceSynthesisPort {
  private worker?: Worker;
  private status: VoiceRuntimeStatus = { kind: "idle" };
  private readonly listeners = new Set<StatusListener>();
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;

  getStatus(): VoiceRuntimeStatus {
    return this.status;
  }

  onStatusChange(listener: StatusListener) {
    this.listeners.add(listener);
    listener(this.status);
    return () => { this.listeners.delete(listener); };
  }

  private setStatus(status: VoiceRuntimeStatus) {
    this.status = status;
    for (const listener of this.listeners) listener(status);
  }

  async warmup(voiceId: PiperVoiceId) {
    if (this.status.kind === "ready" && this.status.loadedVoices.includes(voiceId)) return;
    await this.run(voiceId);
  }

  async synthesize(request: SynthesizeRequest, onPart?: (part: SynthesizedAudio) => void): Promise<SynthesizedAudio> {
    const audio = await this.run(request.voiceId, request, onPart);
    if (!audio) throw new Error("Missing speech output");
    return audio;
  }

  release(error?: Error) {
    this.worker?.terminate();
    this.worker = undefined;
    for (const task of this.pending.values()) {
      window.clearTimeout(task.timeout);
      task.reject(error ?? new Error("Speech cancelled"));
    }
    this.pending.clear();
    this.setStatus(error ? { kind: "error", message: error.message } : { kind: "idle" });
  }

  private run(
    voiceId: PiperVoiceId, request?: SynthesizeRequest, onPart?: (part: SynthesizedAudio) => void
  ): Promise<SynthesizedAudio | undefined> {
    return new Promise((resolve, reject) => {
      const job: VoiceJob = {
        id: ++this.nextId, request, voiceId, stream: !!onPart,
        models: voiceResourceBase("local"), wasm: voiceResourceBase("wasm")
      };
      this.setStatus({ kind: request ? "synthesizing" : "loading", voiceId });
      const timeout = window.setTimeout(() => this.release(new Error("Speech timed out")), 60000);
      this.pending.set(job.id, { voiceId, resolve, reject, timeout, onPart });
      try {
        if (!this.worker) {
          this.worker = new Worker(new URL("./piper-worker.ts", import.meta.url), { type: "module" });
          this.worker.onerror = () => this.release(new Error("Local speech worker failed"));
          this.worker.onmessageerror = () => this.release(new Error("Invalid speech result"));
          this.worker.onmessage = ({ data }: MessageEvent<VoiceResult>) => {
            const task = this.pending.get(data.id);
            if (!task) return;
            if (data.partial && data.audio) {
              task.onPart?.(data.audio);
              return;
            }
            window.clearTimeout(task.timeout);
            this.pending.delete(data.id);
            if (data.error) {
              if (!this.pending.size) this.setStatus({ kind: "error", message: data.error });
              task.reject(new Error(data.error));
              return;
            }
            if (!this.pending.size) this.setStatus({ kind: "ready", loadedVoices: [task.voiceId] });
            task.resolve(data.audio);
          };
        }
        this.worker.postMessage(job);
      } catch (reason) {
        this.release(reason instanceof Error ? reason : new Error("Local speech unavailable"));
      }
    });
  }
}
