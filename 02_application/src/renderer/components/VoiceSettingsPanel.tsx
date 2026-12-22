import { type FormEvent, useEffect, useRef, useState } from "react";
import type { AppLanguage, AppSettings } from "../../domain/entities/app-settings.js";
import {
  DEFAULT_ADJUTANT_MIX, EN_VOICES, RU_VOICES, DE_VOICES,
  type PiperVoiceId, type VoiceSettings,
  normalizePiperVoiceId, normalizeVoiceSettings, speechLanguage, voiceForLanguage,
  VOICE_RATE_MAX, VOICE_RATE_MIN
} from "../../domain/entities/voice-settings.js";
import type { VoiceRuntimeStatus } from "../../domain/ports/voice-synthesis-port.js";
import type { Translator } from "../i18n.js";
import type { VoiceNarratorService } from "../voice/voice-narrator-service.js";

type SaveState = "idle" | "saving" | "saved" | "error";
type Preview = "greeting" | "opponent" | "custom";

export type VoiceSettingsPanelProps = {
  readonly settings: AppSettings | null;
  readonly uiLanguage: AppLanguage;
  readonly onSave: (next: VoiceSettings) => Promise<void>;
  readonly narrator: VoiceNarratorService;
  readonly runtimeStatus: VoiceRuntimeStatus;
  readonly t: Translator;
};

export function VoiceSettingsPanel({ settings, uiLanguage, onSave, narrator, runtimeStatus, t }: VoiceSettingsPanelProps) {
  const [draft, setDraft] = useState(() => normalizeVoiceSettings(settings?.voice));
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [available, setAvailable] = useState<ReadonlySet<string> | null>(null);
  const [inventoryError, setInventoryError] = useState(false);
  const [text, setText] = useState("");
  const savedVoice = useRef(draft);
  const lastMix = useRef(draft.adjutantMix || DEFAULT_ADJUTANT_MIX);

  // A save in another settings tab returns a fresh object. Don't overwrite a
  // voice draft unless the persisted voice settings themselves changed.
  useEffect(() => {
    if (!settings?.voice) return;
    const next = normalizeVoiceSettings(settings.voice);
    const previous = savedVoice.current;
    savedVoice.current = next;
    if ((Object.keys(next) as (keyof VoiceSettings)[]).every(key => previous[key] === next[key])) return;
    setDraft(next);
    if (next.adjutantMix) lastMix.current = next.adjutantMix;
  }, [settings?.voice]);

  useEffect(() => {
    let cancelled = false;
    void window.sc2Assistant?.listAvailableVoices?.()
      .then(({ available }) => { if (!cancelled) setAvailable(new Set(available)); })
      .catch(() => { if (!cancelled) setInventoryError(true); });
    return () => { cancelled = true; };
  }, []);

  const enabled = draft.enabled && draft.provider !== "off";
  const spoken = speechLanguage(draft, uiLanguage);
  const selected = voiceForLanguage(draft, spoken);
  const installed = (id: PiperVoiceId) => available === null || available.has(id);
  const name = (id: PiperVoiceId) => t(`voice.voice.${id}`);
  const update = (patch: Partial<VoiceSettings>) => {
    if (patch.adjutantMix) lastMix.current = patch.adjutantMix;
    setDraft(previous => ({ ...previous, ...patch }));
    setSaveState("idle");
  };
  const play = (kind: Preview, voiceId = selected) => {
    if (!installed(voiceId)) return;
    void narrator.previewPhrase({
      kind, text, voiceId, volume: draft.volume, speakingRate: draft.speakingRate,
      adjutantMix: draft.adjutantMix
    });
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enabled && !installed(selected)) return;
    setSaveState("saving");
    try {
      await onSave(draft);
      setSaveState("saved");
    } catch {
      setSaveState("error");
    }
  }

  const modelRow = (language: AppLanguage) => {
    const id = voiceForLanguage(draft, language);
    const label = t(({ ru: "voice.field.voiceRu", en: "voice.field.voiceEn", de: "voice.field.voiceDe" } as const)[language]);
    const choices = { en: EN_VOICES, ru: RU_VOICES, de: DE_VOICES }[language];
    const previewLabel = t("voice.button.testGreeting") + " · " + name(id);
    return (
      <div className="voice-model" data-selected={language === spoken}>
        <label htmlFor={"voice-model-" + language}>
          <span className="voice-locale">{language.toUpperCase()}</span>
          {label}
        </label>
        <select id={"voice-model-" + language} value={id} onChange={(event) => {
          const value = event.currentTarget.value;
          update(language === "de" ? { voiceDe: normalizePiperVoiceId(value, draft.voiceDe) }
            : language === "ru"
            ? { voiceRu: normalizePiperVoiceId(value, draft.voiceRu) }
            : { voiceEn: normalizePiperVoiceId(value, draft.voiceEn) });
        }}>
          {choices.map(voice => (
            <option key={voice} value={voice} disabled={!installed(voice)}>
              {name(voice)}{installed(voice) ? "" : " · " + t("voice.notDownloaded")}
            </option>
          ))}
        </select>
        <button type="button" className="voice-listen" title={previewLabel} aria-label={previewLabel}
          disabled={!installed(id)} onClick={() => play("greeting", id)}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <path fill="currentColor" stroke="none" d="M3 9h4l5-4v14l-5-4H3z" />
            <path d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />
          </svg>
        </button>
      </div>
    );
  };
  const slider = (key: "adjutantMix" | "volume" | "speakingRate", label: string) => {
    const rate = key === "speakingRate";
    const caption = rate ? draft[key].toFixed(2) + "×" : Math.round(draft[key] * 100) + "%";
    return (
      <label className="voice-slider">
        <span>{label}</span>
        <input type="range" id={"voice-" + key} aria-valuetext={caption}
          min={rate ? VOICE_RATE_MIN : 0} max={rate ? VOICE_RATE_MAX : 1}
          step={0.05} value={draft[key]} onChange={event => update({ [key]: event.currentTarget.valueAsNumber })} />
        <b>{caption}</b>
      </label>
    );
  };
  const statusVoice = runtimeStatus.kind === "ready" ? runtimeStatus.loadedVoices[0]
    : "voiceId" in runtimeStatus ? runtimeStatus.voiceId : undefined;
  return (
    <section className="settings-layout voice-settings-layout">
      <form className="panel settings-form voice-console" onSubmit={submit}>
        <div className="voice-heading">
          <h3>{t("voice.subtitle")}</h3>
          <div className="voice-runtime-status" role="status" title={runtimeStatus.kind === "error" ? runtimeStatus.message : undefined}>
            <span className="voice-runtime-status-label">Piper{statusVoice ? " · " + name(statusVoice) : ""}</span>
            <span className="voice-runtime-status-value" data-kind={runtimeStatus.kind}>
              <span className="voice-runtime-status-dot" />
              {t(`voice.status.${runtimeStatus.kind}`)}
            </span>
          </div>
        </div>

        <div className="voice-columns">
          <div className="voice-column">
            <h4 id="speech-language">{t("voice.section.language")}</h4>
            <div className="voice-choices voice-languages" role="group" aria-labelledby="speech-language">
              {(["auto", "en", "ru", "de"] as const).map(mode => (
                <button key={mode} type="button" data-language={mode} aria-pressed={draft.languageMode === mode}
                  onClick={() => update({ languageMode: mode })}>
                  {t(`voice.languageMode.${mode}`)}
                </button>
              ))}
            </div>
            <p className="voice-hint">{t("voice.uiHint")}</p>
            {modelRow("en")}
            {modelRow("ru")}
            {modelRow("de")}
            {!installed(selected) && <p className="voice-warning" role="alert">{t("voice.warning.missingModel")}</p>}
            {inventoryError && <p className="voice-warning" role="alert">{t("voice.warning.unavailable")}</p>}

            <div className="voice-events">
              <label className="toggle-row">
                <input type="checkbox" id="voice-enabled" checked={enabled}
                  onChange={event => update({ enabled: event.currentTarget.checked, provider: "piper" })} />
                {t("voice.field.enable")}
              </label>
              <label className="toggle-row">
                <input type="checkbox" disabled={!enabled} checked={draft.announceOnLaunch}
                  onChange={event => update({ announceOnLaunch: event.currentTarget.checked })} />
                {t("voice.field.announceLaunch")}
              </label>
              <label className="toggle-row">
                <input type="checkbox" disabled={!enabled} checked={draft.announceOpponentCard}
                  onChange={event => update({ announceOpponentCard: event.currentTarget.checked })} />
                {t("voice.field.announceOpponent")}
              </label>
            </div>
          </div>
          <div className="voice-column">
            <h4 id="speech-effect">{t("voice.field.tone")}</h4>
            <div className="voice-choices" role="group" aria-labelledby="speech-effect">
              <button type="button" aria-pressed={draft.adjutantMix === 0} onClick={() => update({ adjutantMix: 0 })}>
                {t("voice.tone.clean")}
              </button>
              <button type="button" aria-pressed={draft.adjutantMix > 0} onClick={() => update({ adjutantMix: lastMix.current })}>
                {t("voice.tone.adjutant")}
              </button>
            </div>
            {slider("adjutantMix", t("voice.tone.amount"))}
            {slider("volume", t("voice.field.volume"))}
            {slider("speakingRate", t("voice.field.speakingRate"))}
            <h4 className="voice-preview-heading">{t("voice.section.preview")} <strong>{name(selected)}</strong></h4>
            <div className="voice-preview-actions">
              <button type="button" disabled={!installed(selected)} onClick={() => play("greeting")}>
                <span aria-hidden="true">▶</span> {t("voice.button.testGreeting")}
              </button>
              <button type="button" disabled={!installed(selected)} onClick={() => play("opponent")}>
                <span aria-hidden="true">▶</span> {t("voice.button.testOpponent")}
              </button>
              <button type="button" className="voice-stop" onClick={() => narrator.stopAll()}>
                <span aria-hidden="true">■</span> {t("voice.button.stopPreview")}
              </button>
            </div>
            <div className="voice-test-text">
              <textarea aria-label={t("voice.field.text")} placeholder={t("voice.field.placeholder")} maxLength={320}
                value={text} onChange={event => setText(event.currentTarget.value)} rows={2} />
              <button type="button" disabled={!installed(selected) || !/[\p{L}\p{N}]/u.test(text)}
                onClick={() => play("custom")}>{t("voice.button.testText")}</button>
            </div>
            <p className="voice-hint">{t("voice.previewHint")}</p>
          </div>
        </div>

        <div className="form-actions">
          <button className="action-button" type="submit"
            disabled={saveState === "saving" || !settings || (enabled && !installed(selected))}>
            {t("voice.button.save")}
          </button>
          {saveState !== "idle" && <span className={"form-status" + (saveState === "error" ? " error" : "")} role="status">
            {t(saveState === "error" ? "voice.status.saveFailed" : saveState === "saving" ? "voice.status.saving" : "voice.status.saved")}
          </span>}
        </div>
      </form>
    </section>
  );
}
