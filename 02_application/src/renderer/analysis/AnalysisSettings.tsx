import { uiText } from "../messages.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppLanguage, AppSettings } from "../../domain/entities/app-settings.js";
import type { AnalysisCache, CacheTarget } from "../../shared/ipc/analysis.js";
import { forgetCache, formatSize } from "./cache.js";

type Props = { language: AppLanguage; enabled: boolean; onSaved: (settings: AppSettings) => void };

export function AnalysisSettings({ language, enabled, onSaved }: Props) {
  const locale = language;
  const api = typeof window !== "undefined" ? window.sc2Assistant?.analysis : undefined;
  const [cache, setCache] = useState<AnalysisCache>();
  const [question, setQuestion] = useState<CacheTarget>();
  const [action, setAction] = useState<"save" | "purge">();
  const [notice, setNotice] = useState<"saved" | "cleared" | "read" | "busy" | "error">();
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!api) return;
    const token = ++generation.current;
    try {
      const current = await api.cache();
      if (token === generation.current) {
        setCache(current);
        setNotice(prev => prev === "read" ? undefined : prev);
      }
    } catch {
      if (token === generation.current) setNotice("read");
    }
  }, [api]);

  useEffect(() => {
    if (action) return;
    void refresh();
    // Only the visible settings page polls the directory size and queue.
    const timer = window.setInterval(() => void refresh(), cache?.positions.active ? 1800 : 8000);
    return () => { ++generation.current; window.clearInterval(timer); };
  }, [refresh, action, cache?.positions.active]);

  async function toggle() {
    if (!window.sc2Assistant || action) return;
    setQuestion(undefined);
    setAction("save");
    setNotice(undefined);
    try {
      const result = await window.sc2Assistant.saveSettings({ autoRefinePositions: !enabled });
      onSaved(result.settings);
      setNotice("saved");
    } catch { setNotice("error"); }
    finally { setAction(undefined); }
  }

  async function clear(target: CacheTarget) {
    if (!api || action) return;
    setAction("purge");
    setNotice(undefined);
    try {
      await api.clearCache(target);
      forgetCache(target);
      setNotice("cleared");
    } catch (reason) {
      // A file error can occur after some entries were removed.
      if (String(reason) !== "coach_busy") forgetCache(target);
      setNotice(String(reason) === "coach_busy" ? "busy" : "error");
    } finally {
      setQuestion(undefined);
      setAction(undefined);
    }
  }

  const pos = cache?.positions;
  const total = cache ? cache.positions.bytes + cache.coach.bytes : 0;
  const inFlight = Boolean(pos?.active || pos?.queued);
  const title = {
    positions: uiText(locale, "sc2Positions"),
    coach: uiText(locale, "aiReviews"),
    all: uiText(locale, "allAnalysisCache"),
  };
  const notices = {
    saved: uiText(locale, "preferenceSaved"),
    cleared: uiText(locale, "cacheCleared"),
    read: uiText(locale, "couldNotRefreshTheCacheSize"),
    busy: uiText(locale, "aReviewIsInProgressTryClearingIt"),
    error: uiText(locale, "couldNotCompleteTheOperationCheckAccessTo"),
  };
  const problem = notice && !["saved", "cleared"].includes(notice);
  const measuring = uiText(locale, "measuring");

  return <section className="analysis-settings">
    <div className="panel analysis-auto">
      <div className="cache-heading">
        <h3>{uiText(locale, "newReplays")}</h3>
        <span className="cache-local">{uiText(locale, "onThisPc")}</span>
      </div>
      <label className="auto-position-row">
        <input id="auto-refine-positions" type="checkbox" checked={enabled} onChange={() => void toggle()} disabled={!api || !!action} />
        <strong>{uiText(locale, "refinePositionsAutomaticallyAfterAMatch")}</strong>
      </label>
      <p>{uiText(locale, "whileAdjutantIsRunningItChecksNewFiles")}</p>
      <p>{uiText(locale, "forOlderMatchesUseAnalysisRefinePositionsOnly")}</p>
      {pos && inFlight && <div className="cache-progress" role="status">
        <span>{pos.active ? (uiText(locale, "sc2Calculation")) : (uiText(locale, "preparing"))}</span>
        <progress value={pos.percent || undefined} max={100} aria-label={title.positions} />
        <b>{pos.percent ? pos.percent + "%" : "…"}</b>
        {!!pos.queued && <span>{uiText(locale, "queued")}{pos.queued}</span>}
      </div>}
    </div>

    <div className="panel analysis-storage">
      <div className="cache-heading">
        <h3>{uiText(locale, "analysisCache")}</h3>
        <strong className="cache-total">{cache ? formatSize(total, locale) : measuring}</strong>
      </div>
      <div className="cache-kinds">
        {(["positions", "coach"] as const).map(target => {
          const bucket = cache?.[target];
          return <div key={target} className="cache-kind" data-cache={target}>
            <strong>{title[target]}</strong>
            <b>{bucket ? formatSize(bucket.bytes, locale) : "—"}</b>
            <span>{target === "positions" ? (uiText(locale, "matches")) : (uiText(locale, "requests"))} · {bucket?.count ?? "—"}</span>
            <button type="button" className="review-button" disabled={!!action || !bucket || (!bucket.count && !(target === "positions" && inFlight))}
              onClick={() => { setQuestion(target); setNotice(undefined); }}>
              {target === "positions" ? (uiText(locale, "clearPositions")) : (uiText(locale, "clearReviews"))}
            </button>
          </div>;
        })}
      </div>
      <p>{uiText(locale, "sizesIncludePositionFilesAndSavedReviewData")}</p>
      {!question ? <div className="cache-actions">
        <button type="button" className="review-button" disabled={!api || !!action} onClick={() => void refresh()}>{uiText(locale, "refresh")}</button>
        <button type="button" className="review-button cache-delete" disabled={!!action || !cache || (!total && !inFlight)}
          onClick={() => { setQuestion("all"); setNotice(undefined); }}>{uiText(locale, "clearAllAnalysisCache")}</button>
      </div> : <div className="cache-confirm" role="group" aria-label={title[question]} onKeyDown={event => {
        if (event.key === "Escape" && !action) { event.stopPropagation(); setQuestion(undefined); }
      }}>
        <strong>{uiText(locale, "deleteData")} · {title[question]}?</strong>
        {question !== "coach" && <p>{uiText(locale, "calculationAndQueueWillStopYouCanRecalculate")}</p>}
        {question !== "positions" && <p>{uiText(locale, "savedReviewsAndTokenUsageWillBePermanently")}</p>}
        <div className="cache-actions">
          <button type="button" className="review-button" autoFocus disabled={!!action} onClick={() => setQuestion(undefined)}>{uiText(locale, "cancel")}</button>
          <button type="button" className="review-button cache-delete" disabled={!!action} onClick={() => void clear(question)}>{uiText(locale, "confirmDeletion")}</button>
        </div>
      </div>}
    </div>
    {notice && <p className={problem ? "form-status error" : "form-status success"} role={problem ? "alert" : "status"}>{notices[notice]}</p>}
  </section>;
}
