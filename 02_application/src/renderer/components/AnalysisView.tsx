import { uiText } from "../messages.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { ReplayStatus } from "../../shared/ipc/analysis.js";
import type { Translator } from "../i18n.js";
import { MapEmblem } from "../analysis/MapEmblem.js";
import { clock, indexReplay, type Replay } from "../analysis/replay.js";
import { PositionControl, PositionWarning, usePositionTracking } from "../analysis/PositionControl.js";
import { ReplayViewer } from "../analysis/ReplayViewer.js";

type Props = {
  t: Translator;
  language: AppLanguage;
  active: boolean;
  matches: readonly MatchHistoryItem[];
  playerName?: string;
  request: { matchId?: string };
  onSettings: () => void;
};

export function AnalysisView({ t, language, active, matches, playerName, request, onSettings }: Props) {
  const api = typeof window === "undefined" ? undefined : window.sc2Assistant?.analysis;
  const locale = language;
  const [status, setStatus] = useState<ReplayStatus>({ status: "empty" });
  const [replay, setReplay] = useState<Replay | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [legacyDismissed, setLegacyDismissed] = useState(false);
  const [error, setError] = useState("");
  const applied = useRef<Props["request"] | null>(null);
  const operation = useRef(0);
  const list = useMemo(() => matches.filter(item => item.match.replayPath), [matches]);
  const waiting = status.status === "processing" || (status.status === "ready" && replay?.data.id !== status.id && !error);
  const busy = selecting || waiting;

  // Fetch again after a notification: an already cancelled preparation may have
  // emitted its final event before the next request reached the native runtime.
  const refresh = useCallback(async () => {
    if (!api) return;
    const generation = operation.current;
    try {
      const current = await api.status();
      if (operation.current !== generation) return;
      setStatus(current);
      if (current.status === "empty") setReplay(null);
    } catch { if (operation.current === generation) setError("load"); }
  }, [api]);

  const open = useCallback(async (matchId?: string, latest = false) => {
    if (!api) return;
    const generation = ++operation.current;
    setSelecting(true);
    setError("");
    try {
      const result = await (matchId ? api.prepare(matchId) : latest ? api.latest() : api.choose());
      if (operation.current !== generation || !result) return;
      setStatus(result);
      if (result.status === "processing" || result.status === "empty") setReplay(null);
    } catch (reason) {
      if (operation.current === generation) setError(String(reason));
    } finally { if (operation.current === generation) setSelecting(false); }
  }, [api]);

  useEffect(() => {
    if (!active || !api) return;
    const release = api.onUpdate(() => void refresh());
    if (applied.current !== request) {
      applied.current = request;
      void open(request.matchId, !request.matchId);
    } else void refresh();
    return release;
  }, [active, request, open, refresh, api]);
  useEffect(() => {
    if (!active || status.status !== "processing") return;
    const timer = window.setInterval(() => void refresh(), 1200);
    return () => window.clearInterval(timer);
  }, [active, status.status, refresh]);
  useEffect(() => {
    if (!active || !api || selecting || status.status !== "ready" || !status.id || status.id === replay?.data.id) return;
    let live = true;
    const generation = operation.current;
    void api.data(status.id).then(data => {
      if (live && operation.current === generation && data.id === status.id) {
        setReplay(indexReplay(data));
        setLegacyDismissed(false);
        setError("");
      }
    }).catch(() => { if (live && operation.current === generation) setError("load"); });
    return () => { live = false; };
  }, [active, api, replay?.data.id, status.id, status.status, selecting]);

  const message = error === "replay_missing" ? t("match.replayMissing")
    : error === "replay_ambiguous" ? t("match.replayAmbiguous")
    : error ? (uiText(locale, "couldNotOpenThisReplayChooseALocal"))
    : status.status === "error" ? status.error : "";
  const ready = replay && status.status === "ready" && replay.data.id === status.id;
  const tracking = usePositionTracking(api, ready ? replay : null, active);
  const date = (value: string) => new Date(value).toLocaleString(uiText(locale, "dateLocale"), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const title = ({ match, opponent }: MatchHistoryItem) =>
    [date(match.playedAt), match.map, opponent?.nickname, match.durationSeconds ? clock(match.durationSeconds) : ""].filter(Boolean).join("  ·  ");
  const controls = <div className="replay-source">
    {list.length > 0 && <select value={list.some(item => item.match.id === status.matchId) ? status.matchId ?? "" : ""} disabled={busy || !api} aria-label={t("header.matchHistory")}
      onChange={event => { if (event.target.value) void open(event.target.value); }}>
      <option value="">{uiText(locale, "fromMatchHistory")}</option>
      {list.map(item => <option key={item.match.id} value={item.match.id}>{title(item)}</option>)}
    </select>}
    <button type="button" className="review-button accent open-replay" disabled={busy || !api} onClick={() => void open()}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M3 19V5h7l3 3h8v3M3 19l3-8h16l-3 8z" />
      </svg>{uiText(locale, "openReplay")}
    </button>
  </div>;

  return <section className="analysis-view" hidden={!active} aria-labelledby="analysis-heading" data-ready={Boolean(ready)}>
    {ready && api ? <>
      <div className="analysis-header">
        <h3 id="analysis-heading" title={replay.data.map}>{replay.data.map || t("analysis.viewer")}</h3>
        <span className="replay-length" title={replay.data.unscaled ? (uiText(locale, "realTimeAtFasterSpeedTheMissionClock")) : undefined}>
          {clock(replay.data.game_seconds)}{replay.data.unscaled && " *"}
        </span>
        <PositionControl tracking={tracking} locale={locale} />
        {controls}
      </div>
      {message && <div role="alert" className="replay-warning">{message}<button type="button" onClick={() => setError("")}>×</button></div>}
      {!message && <PositionWarning tracking={tracking} locale={locale} />}
      {!message && !tracking.error && !legacyDismissed && replay.data.story.tracker_revision === 1 &&
        <div className="replay-warning replay-legacy" role="status">
          {uiText(locale, "thisOlderAnalysisCannotDistinguishHallucinationsReopenThe")}
          <button type="button" disabled={busy} onClick={() => void open(status.matchId ?? undefined)}>
            {uiText(locale, "reload")}
          </button>
          <button type="button" aria-label={uiText(locale, "dismissNotice")}
            onClick={() => setLegacyDismissed(true)}>×</button>
        </div>}
      <ReplayViewer key={replay.data.id} replay={replay} positions={tracking.positions} active={active && !selecting}
        onRefineOrders={tracking.status.status==="ready" ? () => void tracking.update("refinePositions") : undefined}
        api={api} language={language} playerName={playerName} onSettings={onSettings} />
    </> : <div className="analysis-intro">
      <div className="analysis-start">
        <MapEmblem />
        <span className="eyebrow">{t("header.analysis")}</span>
        <h3 id="analysis-heading">{t("analysis.viewer")}</h3>
        {waiting ? <p className="reading-replay" role="status">{uiText(locale, "readingTrackerEventsAndPreparingTheMap")}</p> :
          <p>{t("analysis.description")}</p>}
        {message && <p className="replay-warning" role="alert">{message}</p>}
        {controls}
        <small>{api ? (uiText(locale, "localPlaybackNeedsNoApiKey"))
          : (uiText(locale, "playbackRequiresTheComposeApplication"))}</small>
      </div>
      {list.length > 0 && api && <aside className="recent-replays">
        <h4>{uiText(locale, "recentMatches")}</h4>
        {list.slice(0, 5).map(item => <button key={item.match.id} type="button" disabled={busy}
          onClick={() => void open(item.match.id)} title={title(item)}>
          <span>{item.match.map || item.opponent?.nickname}</span>
          <small>{date(item.match.playedAt)} · {item.opponent?.nickname}</small>
          <b>{item.match.durationSeconds ? clock(item.match.durationSeconds) : "›"}</b>
        </button>)}
      </aside>}
    </div>}
  </section>;
}
