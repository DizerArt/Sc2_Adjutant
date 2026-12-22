import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import {
  containsFeedbackSecret, feedbackContactLimit, feedbackMessageLimit, feedbackReceipt, supportInvite,
  type FeedbackBridge, type FeedbackCategory, type FeedbackReplay, type FeedbackRequest, type FeedbackSection,
} from "../../shared/ipc/feedback.js";
import {
  coachFeedbackMessage, initialVote, ratings, signed, topics, type CoachReport, type CoachVote,
} from "../analysis/coach-feedback.js";
import { copyScreenshot, prepareScreenshot, previewUrl, type FeedbackScreenshot } from "../platform/feedback-screenshot.js";
import type { Translator } from "../i18n.js";
import { uiText } from "../messages.js";
import "../styles/feedback.css";

const categories = {
  bug: ["feedbackBug", "feedbackBugHint"],
  idea: ["feedbackIdea", "feedbackIdeaHint"],
  other: ["feedbackOther", "feedbackOtherHint"],
} as const;
const errors = {
  feedback_secret: "feedbackSecret", feedback_invalid: "feedbackInvalid", feedback_image: "feedbackPhotoRejected",
  feedback_limited: "feedbackLimited", feedback_offline: "feedbackOffline",
  feedback_replay: "feedbackReplayInvalid", feedback_replay_changed: "feedbackReplayChanged",
  feedback_replay_size: "feedbackReplayLarge", feedback_replay_rejected: "feedbackReplayRejected",
  feedback_replay_unsupported: "feedbackReplayUnsupported",
} as const;
function failureKey(reason: unknown) {
  const code = String(reason);
  return Object.hasOwn(errors, code) ? errors[code as keyof typeof errors] : "feedbackNetwork";
}
type Props = {
  bridge: FeedbackBridge;
  language: AppLanguage;
  section: FeedbackSection;
  version: string | null;
  t: Translator;
  coach?: CoachReport;
  close(): void;
};

export function FeedbackButton({ language, onOpen }: { language: AppLanguage; onOpen(): void }) {
  const label = uiText(language, "feedbackTitle");
  return <button className="feedback-open" type="button" aria-haspopup="dialog" title={label} aria-label={label}
      onClick={onOpen}>
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 3h16v11H9l-5 4v-4H2zM5 7h10M5 10h7" />
      </svg>
      <span>{label}</span>
    </button>;
}

function CoachQuestions({ report, vote, language, disabled, update }: {
  report: CoachReport; vote: CoachVote; language: AppLanguage; disabled: boolean; update(change: Partial<CoachVote>): void;
}) {
  const text = (key: Parameters<typeof uiText>[1]) => uiText(language, key);
  return <>
    <fieldset disabled={disabled}>
      <legend>{text("coachFeedbackQuestion")}</legend>
      {(Object.keys(ratings) as (keyof typeof ratings)[]).map(id => <label key={id}>
        <input type="radio" name="coach-rating" value={id} required checked={vote.rating === id}
          onChange={() => update({ rating: id })} />
        <span>{text(ratings[id])}</span>
      </label>)}
    </fieldset>
    <fieldset className="feedback-topics" disabled={disabled}>
      <legend>{text("coachAreas")}</legend>
      {(Object.keys(topics) as (keyof typeof topics)[]).map(id => <label key={id}>
        <input type="checkbox" value={id} checked={vote.areas.includes(id)}
          onChange={event => update({ areas: event.target.checked
            ? [...vote.areas, id] : vote.areas.filter(area => area !== id) })} />
        <span>{text(topics[id])}</span>
      </label>)}
    </fieldset>
    <div className="feedback-options">
      <label className="feedback-check">
        <input type="checkbox" disabled={disabled} checked={vote.includeMoment}
          onChange={event => update({ includeMoment: event.target.checked })} />
        <span>{text("coachShareMoment")} <b>{report.moment}</b></span>
      </label>
      {report.roundedGap != null && <>
        <label className="feedback-check">
          <input type="checkbox" disabled={disabled} checked={vote.includeGap} aria-describedby="feedback-mmr"
            onChange={event => update({ includeGap: event.target.checked })} />
          <span>{text("coachShareGap")} <b>≈ {signed(report.roundedGap)}</b></span>
        </label>
        <small id="feedback-mmr">{text("coachGapExplanation")}</small>
      </>}
    </div>
  </>;
}

export function FeedbackDialog({ bridge, language, section, version, t, coach, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDialogElement>(null);
  const last = useRef<FeedbackRequest | undefined>(undefined);
  const [mode, setMode] = useState<Awaited<ReturnType<FeedbackBridge["status"]>>>();
  const [category, setCategory] = useState<FeedbackCategory>(coach ? "other" : "bug");
  const [vote, setVote] = useState<CoachVote>(initialVote);
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"message" | "image">();
  const [photo, setPhoto] = useState<FeedbackScreenshot>();
  const [preparing, setPreparing] = useState(false);
  const [replay, setReplay] = useState<FeedbackReplay>();
  const [consent, setConsent] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const mounted = useRef(false);
  const text = (key: Parameters<typeof uiText>[1]) => uiText(language, key);
  const sectionName = t(section === "match" ? "nav.currentMatch" : `nav.${section}`);
  const metadata = [version && "v" + version, sectionName, language.toUpperCase()].filter(Boolean).join("  ·  ");
  const direct = mode === "enabled";
  const manual = mode === "unconfigured";
  const outbound = coach ? coachFeedbackMessage(coach, vote, message) : message.trim();
  // Reserve room for the review context and all optional fields.
  const limit = coach ? 800 : feedbackMessageLimit;
  const secret = containsFeedbackSecret(outbound) || containsFeedbackSecret(contact);
  const tooShort = (!coach || !!replay) && message.trim().length < 3;
  const blocked = busy || preparing || choosing || secret || tooShort || outbound.length > feedbackMessageLimit ||
    (coach && !vote.rating) || (replay && (!direct || !consent)) || (!direct && !manual);
  const warning = secret ? text("feedbackSecret") : error ||
    (replay && tooShort ? text("feedbackReplayRequired") : message && tooShort ? text("feedbackInvalid") : "");

  useEffect(() => {
    const node = dialog.current;
    mounted.current = true;
    node?.showModal();
    if (coach) node?.querySelector<HTMLInputElement>('[name="coach-rating"]')?.focus();
    else input.current?.focus();
    let active = true;
    void bridge.status().then(value => {
      if (active) setMode(value);
    }).catch(() => { if (active) setMode("offline"); });
    return () => { active = false; mounted.current = false; node?.close(); };
  }, [bridge, coach]);

  useEffect(() => () => {
    if (replay) void bridge.discardReplay(replay.ticket).catch(() => {});
  }, [bridge, replay]);

  function edited() {
    setError("");
    setCopied(undefined);
  }

  async function attachReplay() {
    if (busy || choosing || preparing || !direct || replay || photo) return;
    edited();
    setConsent(false);
    setChoosing(true);
    try {
      const selected = await bridge.chooseReplay(coach?.localReplayId);
      if (!selected) return;
      if (mounted.current) setReplay(selected);
      else await bridge.discardReplay(selected.ticket);
    } catch (reason) {
      setError(text(failureKey(reason)));
    } finally {
      setChoosing(false);
    }
  }

  async function attach(files: File[]) {
    if (busy || preparing || choosing || !files.length || receipt || preview.current?.open) return;
    if (replay) { setError(text("feedbackOnlyOne")); return; }
    edited();
    setPhoto(undefined);
    if (files.length !== 1) {
      setError(text("feedbackPhotoBad"));
      return;
    }
    setPreparing(true);
    try {
      setPhoto(await prepareScreenshot(files[0]));
    } catch {
      setError(text("feedbackPhotoBad"));
    } finally {
      setPreparing(false);
    }
  }

  async function copyPhoto() {
    if (!photo || !manual || busy || preparing) return;
    edited();
    setBusy(true);
    try {
      await copyScreenshot(photo);
      setCopied("image");
    } catch {
      setError(text("feedbackPhotoCopyError"));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked) return;
    setError("");
    setBusy(true);
    try {
      if (manual) {
        const heading = "SC2 Adjutant · " + metadata + " · " + text(categories[category][0]);
        await navigator.clipboard.writeText(heading + "\n" + outbound);
        setCopied("message");
        return;
      }
      const fields = {
        category, section, language, message: outbound, contact: contact.trim(),
        ...(photo ? { screenshot: photo.data } : {}),
        ...(replay && consent ? { replay: { ticket: replay.ticket, consent: true as const } } : {}),
      };
      const previous = last.current;
      if (!previous || previous.message !== fields.message || previous.contact !== fields.contact ||
          previous.category !== category || previous.language !== language || previous.screenshot !== fields.screenshot ||
          previous.replay?.ticket !== fields.replay?.ticket) {
        last.current = { ...fields, requestId: crypto.randomUUID() };
      }
      const request = last.current!;
      const result = await bridge.send(request);
      if (result.id !== request.requestId) throw Error();
      last.current = undefined;
      setMessage("");
      setContact("");
      setPhoto(undefined);
      setReplay(undefined);
      setConsent(false);
      setReceipt(feedbackReceipt(result.id));
    } catch (reason) {
      setError(text(manual ? "feedbackCopyError" : failureKey(reason)));
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className={coach ? "feedback-dialog feedback-coach" : "feedback-dialog"}
    aria-labelledby="feedback-title" aria-modal="true"
    onPaste={event => {
      if (!event.clipboardData.files.length || preview.current?.open) return;
      event.preventDefault();
      void attach(Array.from(event.clipboardData.files));
    }}
    onCancel={event => { event.preventDefault(); if (!busy && !choosing) close(); }}>
    <header>
      <div>
        <h2 id="feedback-title">{text(coach ? "rateCoach" : "feedbackTitle")}</h2>
        <div className="feedback-meta">{metadata}</div>
        {coach && !receipt && <div className="feedback-meta">{[
          coach.model, coach.skill, coach.language.toUpperCase(), coach.patch, coach.matchup,
          coach.source && text(coach.source === "sc2" ? "coachFeedbackPositions" : "coachFeedbackEvents"),
        ].filter(Boolean).join("  ·  ")}</div>}
      </div>
      <button className="feedback-close" type="button" disabled={busy || choosing} onClick={close} aria-label={text("feedbackClose")}>×</button>
    </header>
    {receipt ? <section className="feedback-result" role="status">
      <strong>{text("feedbackThanks")}</strong>
      <p>{text("feedbackNumber")} <code>{receipt}</code></p>
      <button type="button" className="feedback-primary" onClick={close} autoFocus>{text("feedbackClose")}</button>
    </section> : <form onSubmit={submit} autoComplete="off">
      <div className="feedback-body">
        {coach ? <CoachQuestions report={coach} vote={vote} language={language} disabled={busy}
          update={change => { setVote(current => ({ ...current, ...change })); edited(); }} /> :
        <fieldset disabled={busy} aria-label={text("feedbackCategory")}>
          {(Object.keys(categories) as FeedbackCategory[]).map(id => <label key={id}>
            <input type="radio" name="feedback-category" value={id} checked={category === id}
              onChange={() => { setCategory(id); edited(); }} />
            <span>{text(categories[id][0])}</span>
          </label>)}
        </fieldset>}
        <p className="feedback-tip" id="feedback-tip">{text("coachFeedbackHint")}</p>
        <label className="feedback-field">
          <span>{text(coach && !replay ? "coachFeedbackText" : "feedbackText")} <small>{message.length} / {limit}</small></span>
          <textarea ref={input} rows={coach ? 3 : 4} required={!coach || !!replay} maxLength={limit} disabled={busy}
            aria-describedby="feedback-tip"
            placeholder={text(coach || replay ? "coachFeedbackPlaceholder" : categories[category][1])} value={message}
            onChange={event => { setMessage(event.target.value); edited(); }} />
        </label>
        {direct && <label className="feedback-field">
          <span>{text("feedbackContact")}</span>
          <input type="text" maxLength={feedbackContactLimit} disabled={busy} value={contact}
            onChange={event => { setContact(event.target.value); edited(); }} placeholder={text("feedbackContactHint")} />
        </label>}
        <input hidden ref={picker} type="file" accept="image/png,image/jpeg,image/webp" disabled={busy || preparing || choosing || !!replay}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void attach(files);
          }} />
        {replay ? <section className="feedback-replay">
          <div className="feedback-photo-actions">
            <strong><bdi>{replay.name}</bdi> · {Math.ceil(replay.size / 1024)} KiB</strong>
            <button type="button" disabled={busy}
              onClick={() => { setReplay(undefined); setConsent(false); edited(); }}>{text("feedbackRemove")}</button>
          </div>
          <p className="feedback-note" id="feedback-file-notice">{text("feedbackReplayPrivacy")}</p>
          <label className="feedback-check">
            <input type="checkbox" required disabled={busy} checked={consent} aria-describedby="feedback-file-notice"
              onChange={event => { setConsent(event.target.checked); edited(); }} />
            <span>{text("feedbackReplayConsent")}</span>
          </label>
        </section> : photo ? <div className="feedback-attachment">
          <button type="button" className="feedback-thumb" onClick={() => preview.current?.showModal()}
            aria-label={text("feedbackPreview")} title={text("feedbackPreview")}>
            <img src={previewUrl(photo)} alt="" />
          </button>
          <div className="feedback-photo-info">
            <small>{photo.width} × {photo.height} · {Math.ceil(photo.bytes / 1024)} KiB</small>
            <div className="feedback-photo-actions">
              <button type="button" disabled={busy || preparing} onClick={() => picker.current?.click()}>{text("feedbackReplace")}</button>
              <button type="button" disabled={busy || preparing} onClick={() => { setPhoto(undefined); edited(); }}>{text("feedbackRemove")}</button>
              {manual && <button type="button" disabled={busy || preparing} onClick={copyPhoto}>
                {text(copied === "image" ? "feedbackCopied" : "feedbackPhotoCopy")}
              </button>}
            </div>
            <small>{text(preparing ? "feedbackPhotoPreparing" : "feedbackPhotoNotice")}</small>
          </div>
          <dialog className="feedback-preview" ref={preview} aria-label={text("feedbackPreview")}
            onCancel={event => event.stopPropagation()}>
            <img src={previewUrl(photo)} alt={text("feedbackPreview")} />
            <button type="button" className="feedback-close" onClick={() => preview.current?.close()}
              aria-label={text("feedbackClose")}>×</button>
          </dialog>
        </div> : <div className="feedback-upload">
          {direct && <button className="feedback-pick-replay" type="button" disabled={busy || preparing || choosing}
            onClick={attachReplay}>
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M3 2h10l4 4v12H3zM12 2v5h5" /><path d="M8 8v6l5-3z" />
            </svg>
            {text(choosing ? "feedbackReplayBusy" : coach ? "feedbackReplayThis" : "feedbackReplayAttach")}
          </button>}
          <button type="button" disabled={busy || preparing || choosing} title={text("feedbackPhotoHint")}
            onClick={() => picker.current?.click()}>
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="2" y="3" width="16" height="14" rx="1" /><circle cx="7" cy="8" r="1.5" />
              <path d="m3 15 4-4 3 3 4-5 4 5" />
            </svg>
            {text(preparing ? "feedbackPhotoPreparing" : "feedbackAttach")}
          </button>
          <small>{text(direct ? "feedbackReplayHint" : "feedbackPhotoHint")}</small>
        </div>}
        {manual && photo && <p className="feedback-note">{text("feedbackManualPhoto")}</p>}
        {coach && <>
          {!secret && <details className="feedback-outbound">
            <summary>{text("coachFeedbackPreview")}</summary>
            <pre>{outbound}</pre>
          </details>}
          <p className="feedback-note">{text("coachFeedbackPrivacy")}</p>
        </>}
        {mode && <p className="feedback-note">{text(direct ? "feedbackPrivacy" : manual ? "feedbackManual" : "feedbackOffline")}</p>}
      </div>
      <footer>
        {warning && <p className="feedback-warning" role="alert">{warning}</p>}
        {manual && <a className="feedback-discord" href={supportInvite}>{text("feedbackDiscord")} ↗</a>}
        {mode !== "offline" && <button className="feedback-primary" type="submit"
          disabled={!!blocked} aria-live="polite">
          {text(manual ? (copied === "message" ? "feedbackCopied" : "feedbackCopy") : busy ? "feedbackBusy" : "feedbackSubmit")}
        </button>}
        {mode === "offline" && <button className="feedback-primary" type="button" onClick={close}>{text("feedbackClose")}</button>}
      </footer>
    </form>}
  </dialog>;
}
