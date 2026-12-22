import { useEffect, useRef, useState, type FormEvent } from "react";
import { normalizeLanguage, type AppLanguage } from "../../domain/entities/app-settings.js";
import type { AnalysisBridge, CoachModel, KeyCheck, KeyStatus, ProviderId } from "../../shared/ipc/analysis.js";
import { uiText } from "../messages.js";
import { errorMessage } from "./coach-error.js";
import { CoachSpending } from "./CoachSpending.js";
import { displayModel, keyFor, ModelOptions, money, providerIds, providerOf, providers } from "./providers.js";
import "./providers.css";

export function CoachNotice({ language }: { language: AppLanguage }) {
  return <p className="coach-disclosure">{uiText(language, "coachDisclosure")}</p>;
}

type SettingsProps = {
  status: KeyStatus; locale: AppLanguage; api: AnalysisBridge; busy: boolean;
  onStatus: (value: KeyStatus) => void; lock: (busy: boolean) => void;
};

function PriceHint({ model, locale, tags }: { model: CoachModel; locale: AppLanguage; tags?: boolean }) {
  const routed = model.provider === "openrouter";
  return <div className="coach-prices">
    <strong>{tags ? uiText(locale, "apiTags") + " · " : ""}{routed ? "OR · " + model.label : model.label}</strong>
    {model.input == null || model.output == null ? <span>{uiText(locale, "routerRate")}</span> : <>
      <span>{uiText(locale, routed ? "routerRatesPerMillion" : "per1mTokens")}</span>
      <span>{uiText(locale, "input")} <b>{money(model.input)}</b></span>
      {model.cached != null && <span>{uiText(locale, "cached")} <b>{money(model.cached)}</b></span>}
      <span>{uiText(locale, "output")} <b>{money(model.output)}</b></span>
    </>}
  </div>;
}

function CoachPreferences({ status, locale, api, onStatus, busy, lock }: SettingsProps) {
  const [model, setModel] = useState(status.model);
  const [tagModel, setTagModel] = useState(status.tagModel ?? "");
  const [answer, setAnswer] = useState<AppLanguage>(status.language ?? locale);
  const [filter, setFilter] = useState("");
  const [result, setResult] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const current = status.models.find(m => m.id === model);
  const tags = tagModel && tagModel !== model ? status.models.find(m => m.id === tagModel) : null;
  const connected = providerIds.some(p => status.providers[p] === "saved");
  const available = (id: string) => status.models.some(m => m.id === id) &&
    (!connected || keyFor(status, id) === "saved");
  const valid = available(model) && (!tagModel || available(tagModel));
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !valid) return;
    lock(true);
    setResult("saving");
    try {
      await api.saveCoachPreferences(model, answer, tagModel || null);
      onStatus(await api.keyStatus());
      setResult("saved");
      setFilter("");
    } catch { setResult("error"); }
    finally { lock(false); }
  }
  return <form className="coach-preferences" onSubmit={e => void save(e)}>
    {status.providers.openrouter === "saved" && status.models.length > 35 &&
      <input type="search" className="coach-filter" autoComplete="off" aria-label={uiText(locale, "searchCoachModels")}
        placeholder={uiText(locale, "searchCoachModels")} value={filter} onChange={e => setFilter(e.target.value)} />}
    <div className="coach-preference-fields">
      <label>{uiText(locale, "defaultModel")}
        <select id="coach-model" title={displayModel(model, status.models)} value={model} disabled={busy}
          onChange={e => { setModel(e.target.value); setResult("idle"); }}>
          <ModelOptions status={status} selected={model} filter={filter} />
        </select>
      </label>
      <label>{uiText(locale, "tagModel")}
        <select id="coach-tag-model" title={displayModel(tagModel || model, status.models)} value={tagModel} disabled={busy}
          onChange={e => { setTagModel(e.target.value); setResult("idle"); }}>
          <option value="">{uiText(locale, "inheritModel")}</option>
          <ModelOptions status={status} selected={tagModel} filter={filter} />
        </select>
      </label>
      <label>{uiText(locale, "coachingLanguage")}
        <select id="coach-language" value={answer} disabled={busy}
          onChange={e => { setAnswer(normalizeLanguage(e.target.value)); setResult("idle"); }}>
          <option value="ru">Русский</option>
          <option value="en">English</option>
          <option value="de">Deutsch</option>
        </select>
      </label>
      <button className="review-button accent" type="submit" disabled={busy || !valid}>
        {uiText(locale, "savePreferences")}
      </button>
    </div>
    {current && <PriceHint model={current} locale={locale} />}
    {tags && <PriceHint model={tags} locale={locale} tags />}
    {!valid ? <p className="key-warning">{uiText(locale, "apiModelInactive")}</p>
      : result === "saved" ? <p role="status" className="success">{uiText(locale, "modelAndLanguageSaved")}</p>
      : <p>{uiText(locale, "apiOnlyExisting")}</p>}
    {result === "error" && <p role="alert" className="form-status error">{uiText(locale, "preferencesCouldNotBeSaved")}</p>}
  </form>;
}

const serviceNotes = { openrouter: "routerGuide", kimi: "kimiRegion", qwen: "qwenRegion" } as const;
const placeholders = { openai: "sk-…", anthropic: "sk-ant-…", gemini: "AIza… / AQ.…", kimi: "sk-…", qwen: "sk-…", openrouter: "sk-or-v1-…" };

type Action = "save" | "remove" | "test" | "catalog";
function ProviderKeys({ status, locale, api, onStatus, busy, lock }: SettingsProps) {
  const [provider, setProvider] = useState<ProviderId>(providerOf(status.model));
  const field = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [check, setCheck] = useState<KeyCheck>();
  const state = status.providers[provider];
  const exists = state !== "empty";
  const serviceNote = serviceNotes[provider as keyof typeof serviceNotes];
  function reset() {
    setConfirm(false);
    setError("");
    setCheck(undefined);
    setNotice("");
  }
  async function change(action: Action) {
    if (busy || !field.current || (action !== "save" && field.current.value)) return;
    reset();
    lock(true);
    setPending(action);
    try {
      if (action === "test") {
        setCheck(await api.checkKey(provider));
        setNotice(uiText(locale, "keyCheckSuccess"));
        return;
      }
      if (action === "catalog") {
        const count = await api.refreshRouterModels();
        setNotice(uiText(locale, "routerCount") + " · " + count);
      } else {
        const job = action === "remove" ? api.removeKey(provider) : api.saveKey(field.current.value.trim(), provider);
        field.current.value = "";
        await job;
        setNotice(uiText(locale, action === "remove" ? "keyRemovedFromThisComputer" : "coachKeySaved"));
      }
      onStatus(await api.keyStatus());
    } catch (reason) {
      setNotice("");
      setError(errorMessage(String(reason), locale));
    } finally {
      if (field.current) field.current.value = "";
      setEditing(false);
      setPending(undefined);
      lock(false);
    }
  }
  return <section className="provider-section">
    <div className="provider-heading">
      <h4>{uiText(locale, "coachProviders")}</h4>
      <span className="key-indicator" data-state={state}>{providers[provider]} · {uiText(locale,
        state === "saved" ? "keySaved" : state === "locked" ? "locked" : "noKey")}</span>
    </div>
    <div role="group" aria-label={uiText(locale, "coachProviders")} className="provider-list">
      {providerIds.map(p => <button key={p} type="button" aria-pressed={p === provider} data-provider={p}
        data-key={status.providers[p]} disabled={busy} onClick={() => {
          if (p === provider) return;
          if (field.current) field.current.value = "";
          reset();
          setEditing(false);
          setProvider(p);
        }}>
        <span aria-hidden="true" className="provider-dot" />{providers[p]}
        <small>{uiText(locale, status.providers[p] === "saved" ? "keySaved" : status.providers[p] === "locked" ? "locked" : "noKey")}</small>
      </button>)}
    </div>
    <form className="coach-key-form" onSubmit={event => { event.preventDefault(); void change("save"); }} autoComplete="off">
      <label htmlFor="coach-key">{providers[provider]} · {uiText(locale, "keyFormLabel")}</label>
      {serviceNote && <p className="provider-note">{uiText(locale, serviceNote)}</p>}
      <div className="coach-input-row">
        <input ref={field} key={provider} id="coach-key" aria-describedby="coach-provider" type="password"
          placeholder={placeholders[provider]} autoComplete="new-password" spellCheck={false} autoCapitalize="off"
          disabled={busy} maxLength={513} required
          onInput={event => { reset(); setEditing(!!event.currentTarget.value); }} />
        <button type="submit" className="review-button accent" disabled={busy}>{uiText(locale, exists ? "replaceKey" : "saveKey")}</button>
        {state === "saved" && <button className="review-button" type="button" disabled={busy || editing || status.offline}
          onClick={() => void change("test")}>{uiText(locale, pending === "test" ? "checkingApi" : "checkConnection")}</button>}
      </div>
      {editing && exists && <p className="provider-note">{uiText(locale, "saveBeforeProbe")}</p>}
      {state === "locked" && <p role="alert">{uiText(locale, "windowsCouldNotDecryptTheKeyInThis")}</p>}
      {error && <p role="alert" className="form-status error">{error}</p>}
      {notice && <p className="form-status success" role="status">{notice}</p>}
      {provider === "openrouter" && check?.spent != null && <div className="router-spend">
        <strong>{uiText(locale, "routerKeySpend")}</strong>
        <span>{uiText(locale, "apiAllTime")} <b>{money(check.spent)}</b></span>
        {check.month != null && <span>{uiText(locale, "apiMonth")} <b>{money(check.month)}</b></span>}
        {check.today != null && <span>{uiText(locale, "apiToday")} <b>{money(check.today)}</b></span>}
        {check.limitRemaining != null && <span>{uiText(locale, "routerLimit")} <b>{money(check.limitRemaining)}</b></span>}
      </div>}
      {provider === "openrouter" && <div className="router-catalog">
        <button className="review-button" type="button" disabled={busy || editing || status.offline} onClick={() => void change("catalog")}>
          {uiText(locale, pending === "catalog" ? "checkingApi" : "routerRefresh")}
        </button>
        <small>{uiText(locale, "routerHelp")}</small>
      </div>}
      <p id="coach-provider">{uiText(locale, "selectCoachKey")}</p>
      {exists && !editing && <div className="coach-remove">
        {confirm && <span>{uiText(locale, "removeTheLocalCopy")}</span>}
        <button className="ghost-button" type="button" disabled={busy}
          onClick={() => confirm ? void change("remove") : setConfirm(true)}>
          {uiText(locale, confirm ? "yesRemove" : "removeKey")}
        </button>
        {confirm && <button className="ghost-button" type="button" disabled={busy} onClick={() => setConfirm(false)}>{uiText(locale, "cancel")}</button>}
      </div>}
    </form>
  </section>;
}


export function CoachSettings({ language }: { language: AppLanguage }) {
  const api = typeof window !== "undefined" ? window.sc2Assistant?.analysis : undefined;
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [usage, setUsage] = useState(false);
  useEffect(() => {
    let live = true;
    if (api) void api.keyStatus().then(value => { if (live) setStatus(value); },
      () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api]);
  const props = status && api && { status, api, locale: language, busy, onStatus: setStatus, lock: setBusy };
  return <section className="panel coach-settings">
    <div className="coach-settings-heading">
      <div>
        <span className="eyebrow">SC2 Coach {status?.skill}</span>
        <h3>{uiText(language, "aiCoach")}</h3>
      </div>
      {props && <div className="coach-sections" role="group" aria-label={uiText(language, "aiCoach")}>
        <button type="button" disabled={busy} aria-pressed={!usage} onClick={() => setUsage(false)}>
          {uiText(language, "coachConnections")}
        </button>
        <button type="button" disabled={busy} aria-pressed={usage} onClick={() => setUsage(true)}>
          {uiText(language, "apiSpending")}
        </button>
      </div>}
    </div>
    {!api && <p>{uiText(language, "manageYourKeyInComposeForWindows")}</p>}
    {failed && <p role="alert">{uiText(language, "windowsSecureStorageIsUnavailable")}</p>}
    {props && usage && <CoachSpending models={props.status.models} api={props.api} locale={language} />}
    {props && !usage && <>
      <CoachPreferences {...props} />
      <ProviderKeys {...props} />
      {props.status.offline && <p>{uiText(language, "networkCallsAreDisabledInThisTestProfile")}</p>}
    </>}
    {!usage && <CoachNotice language={language} />}
  </section>;
}
