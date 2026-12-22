import { useEffect, useMemo, useRef, useState } from "react";
import type { AppSettings } from "../../domain/entities/app-settings.js";
import { normalizeVoiceSettings, speechLanguage, voiceForLanguage } from "../../domain/entities/voice-settings.js";
import type { VoiceRuntimeStatus } from "../../domain/ports/voice-synthesis-port.js";
import { createTranslator } from "../i18n.js";
import { VoiceAudioPlayer } from "./audio-player.js";
import { PiperRuntime } from "./piper-runtime.js";
import { VoiceNarratorService } from "./voice-narrator-service.js";

export type VoiceController = {
  readonly narrator: VoiceNarratorService;
  readonly status: VoiceRuntimeStatus;
};

export function useVoiceNarrator(settings: AppSettings | null): VoiceController {
  const voice = useMemo(() => normalizeVoiceSettings(settings?.voice), [settings?.voice]);
  const language = settings?.language ?? "en";
  const current = useRef({ voice, language });
  current.current = { voice, language };
  const enabled = !!settings && voice.enabled && voice.provider !== "off";
  const voiceId = voiceForLanguage(voice, speechLanguage(voice, language));
  const [status, setStatus] = useState<VoiceRuntimeStatus>({ kind: "idle" });

  // Construction is cheap. Both the worker and the audio device stay off
  // until narration is enabled or the user explicitly requests a preview.
  const [runtime] = useState(() => {
    const tts = new PiperRuntime();
    const player = new VoiceAudioPlayer();
    const narrator = new VoiceNarratorService({
      tts, player,
      getSettings: () => current.current.voice,
      getUiLanguage: () => current.current.language,
      getTranslator: createTranslator
    });
    return { tts, player, narrator };
  });

  useEffect(() => {
    const unsubscribe = runtime.tts.onStatusChange(setStatus);
    return () => {
      unsubscribe();
      runtime.narrator.stopAll();
      runtime.tts.release();
      runtime.player.dispose();
    };
  }, [runtime]);

  const launched = useRef(false);
  useEffect(() => {
    if (!settings) return;
    const firstLaunch = !launched.current;
    launched.current = true;
    if (!enabled) {
      runtime.narrator.stopAll();
      runtime.tts.release();
      return;
    }
    let cancelled = false;
    void runtime.tts.warmup(voiceId).then(() => {
      if (!cancelled && firstLaunch) void runtime.narrator.announceLaunch();
    }).catch(() => { /* The voice panel shows the worker error. */ });
    return () => {
      cancelled = true;
      runtime.narrator.stopAll();
    };
  }, [!!settings, enabled, voiceId, runtime]);

  useEffect(() => {
    if (!enabled || !window.sc2Assistant?.onVoiceSpeak) return;
    return window.sc2Assistant.onVoiceSpeak(event => {
      switch (event.kind) {
        case "launch": void runtime.narrator.announceLaunch(); break;
        case "opponent": void runtime.narrator.announceOpponentCard(event.data); break;
        case "match": void runtime.narrator.announceMatchSummary(event.data); break;
      }
    });
  }, [enabled, runtime]);

  // A test while announcements are off shouldn't keep a model resident.
  useEffect(() => {
    if (enabled || status.kind !== "ready") return;
    const timer = window.setTimeout(() => runtime.tts.release(), 30000);
    return () => window.clearTimeout(timer);
  }, [runtime, enabled, status]);

  return { narrator: runtime.narrator, status };
}
