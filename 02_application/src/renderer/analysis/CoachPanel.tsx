import { raceLabel } from "../i18n.js";
import { errorMessage } from "./coach-error.js";
import { uiText } from "../messages.js";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { coachReport, CoachFeedbackContext } from "./coach-feedback.js";
import type { AnalysisBridge, Battle, CoachRun, KeyStatus } from "../../shared/ipc/analysis.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { onCacheClear } from "./cache.js";
import { CoachComparison } from "./CoachComparison.js";
import { OpeningMechanics } from "./CoachInsights.js";
import { displayModel, keyFor, ModelOptions } from "./providers.js";
import { CoachNotice } from "./CoachSettings.js";
import { CoachPreview, arrivalSeconds, checkpointSeconds, constructionSeconds } from "./CoachPreview.js";
import { CoachResponse } from "./CoachResponse.js";
import { clock, profilePid, shownName, type Replay } from "./replay.js";

type Props = {
  captureMoment: () => number;
  hasPositions?: boolean;
  api: AnalysisBridge; replay: Replay; language: AppLanguage; playerName?: string; active: boolean;
  onSettings: () => void; onBattle: (b: Battle) => void; onTime: (seconds: number) => void;
};

export function CoachPanel({ api, replay, language, playerName, active, onSettings, onBattle, onTime, hasPositions, captureMoment }: Props) {
  const locale = language;
  const openFeedback = useContext(CoachFeedbackContext);
  const { players, battles, id } = replay.data;
  const twoTeams = replay.data.teams.length === 2;
  const ownPid = profilePid(players, playerName);
  const [choice, setPid] = useState<number>();
  const pid = choice ?? ownPid ?? players[0].pid;
  const [keys, setKeys] = useState<KeyStatus | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const current = useRef(false);
  const [choiceModel, setModel] = useState<{ base: string; value: string }>();
  const [pick, setPick] = useState<string>();
  const [history, setHistory] = useState<{ scope: string; runs: CoachRun[] }>();
  const answer = keys?.language ?? language;
  const scope = [id, pid, answer, keys?.skill].join("/");
  const model = choiceModel && choiceModel.base === keys?.model ? choiceModel.value : keys?.model;
  const [filter, setFilter] = useState("");
  const keyState = keys && model ? keyFor(keys, model) : "empty";
  const listed = keys?.models.some(item => item.id === model);
  const runs = history?.scope === scope ? history.runs : [];
  const selected = runs.find(r => r.model === model && r.id === pick) ?? runs.find(r => r.model === model);
  const review = selected?.review;
  const hasIllusions = useMemo(() => replay.data.story.events.some(e => e.hallucination), [replay]);
  const seekReview = useCallback((seconds: number) => {
    const stamp = clock(seconds);
    const exact = checkpointSeconds(replay.data, stamp);
    const fight = exact === undefined ? battles.find(b => clock(b.start / replay.hz) === stamp) : undefined;
    onTime(exact ?? (fight ? fight.start / replay.hz : constructionSeconds(replay.data, stamp)
      ?? arrivalSeconds(replay.data, pid, stamp) ?? seconds));
  }, [replay, battles, onTime, pid]);

  useEffect(() => onCacheClear(target => {
    if (target === "positions") return;
    setHistory(undefined);
    setPick(undefined);
    setProblem("");
  }), []);

  useEffect(() => {
    if (!active) return;
    let live = true;
    setKeys(null);
    setProblem("");
    void api.keyStatus().then(result => { if (live) setKeys(result); },
      () => { if (live) setProblem("key_locked"); });
    return () => { live = false; };
  }, [active, api]);

  useEffect(() => {
    if (!active || !keys || busy) return;
    let live = true;
    void api.coachHistory(id, pid, answer).then(saved => {
      if (!live) return;
      setHistory(prev => {
        const unsaved = prev?.scope === scope ? prev.runs.filter(r => !r.saved) : [];
        return { scope, runs: [...unsaved, ...saved] };
      });
    }, () => { if (live) setProblem("coach_storage"); });
    return () => { live = false; };
  }, [active, api, id, pid, scope, answer, keys, busy]);

  async function ask() {
    if (current.current || !keys || keyState !== "saved" || keys.offline || !model || !listed) return;
    current.current = true;
    setBusy(true);
    setProblem("");
    try {
      const result = await api.coach(id, pid, answer, model);
      setHistory({ scope, runs: [result, ...runs].slice(0, 50) });
      setPick(result.id);
    } catch (reason) { setProblem(String(reason)); }
    finally { setBusy(false); current.current = false; }
  }

  function selectModel(base: string, value: string, run?: CoachRun) {
    setModel({ base, value });
    setFilter("");
    setPick(run?.id);
    setProblem("");
  }

  return <section className="coach-panel">
    <label>{uiText(locale, "chooseAPlayer")}
      <select value={pid} disabled={busy} onChange={event => { setPid(Number(event.target.value)); setProblem(""); }}>
        {players.map(p => <option key={p.pid} value={p.pid}>
          {shownName(p.name)}{p.pid === ownPid && (uiText(locale, "youLabel"))}
          {p.race && " · " + raceLabel(p.race, locale)}{players.length > 1 && " · P" + p.pid}
        </option>)}
      </select>
    </label>
    <OpeningMechanics key={id} game={replay.data} locale={locale} />
    {keys && <>
      {keys.providers.openrouter === "saved" && keys.models.length > 35 &&
        <input type="search" className="coach-filter" autoComplete="off" disabled={busy}
          aria-label={uiText(locale, "searchCoachModels")} placeholder={uiText(locale, "searchCoachModels")}
          value={filter} onChange={event => setFilter(event.target.value)} />}
      <label>{uiText(locale, "reviewModel")}
        <select id="review-model" title={model && displayModel(model, keys.models)} value={model} disabled={busy}
          onChange={event => selectModel(keys.model, event.target.value)}>
          <ModelOptions status={keys} selected={model ?? ""} filter={filter} />
        </select>
      </label>
      <div className="coach-meta">
        <small>Coach {keys.skill} · {({"ru": "Русский", en: "English", de: "Deutsch"})[answer]}{replay.data.patch && " · SC2 " + replay.data.patch}</small>
        <button className="coach-link" type="button" disabled={busy} onClick={onSettings}>
          {keyState === "saved" ? (uiText(locale, "settings")) : (uiText(locale, "setUpKey"))}
        </button>
      </div>
      {replay.data.story.tracker_revision === 2 && <small className="coach-legacy">{uiText(locale, "reopenTheOriginalReplayOnceToLoadApm")}</small>}
      {!replay.data.patch && <small>{uiText(locale, "gameVersionUnknownReopenTheReplayToCheck")}</small>}
      {keys.offline && <p>{uiText(locale, "networkCallsAreDisabledInThisTestProfile")}</p>}
      {!listed && <p>{uiText(locale, "apiNoCatalog")}</p>}
      {listed && keyState !== "saved" && <p>{keyState === "locked" ? errorMessage("key_locked", locale)
        : uiText(locale, "saveProviderKey")}</p>}
      <small className="coach-coverage" data-refined={twoTeams && !!hasPositions}>
        {!twoTeams
          ? (uiText(locale, "scoutingAndMovementSummariesRequireTwoTeams"))
          : hasPositions
          ? (uiText(locale, "sc2PositionsAreAvailableForScoutingAndMovement"))
          : (uiText(locale, "eventBasedReviewRefinePositionsBeforeRequestingA"))}
      </small>
      {model && <CoachPreview key={id + "/" + pid} game={replay.data} api={api} pid={pid}
        model={model} answer={answer} active={active} locale={locale} refined={!!hasPositions} onTime={onTime} />}
      {listed && keyState === "saved" && <button className="review-button accent request-coach" disabled={busy || keys.offline || !model} type="button" onClick={() => void ask()}>
        {busy ? (uiText(locale, "reviewing")) : selected ? (uiText(locale, "requestAgain")) : (uiText(locale, "reviewWithAi"))}
      </button>}
      {listed && model && keyState === "saved" && <small className="coach-charges">
        <b>{displayModel(model, keys.models)}</b> · {uiText(locale, "coachCharge")}
      </small>}
      <CoachComparison runs={runs} models={keys.models} selected={selected} locale={locale} disabled={busy}
        onSelect={run => selectModel(keys.model, run.model, run)} />
    </>}
    {problem && <p role="alert" className="form-status error">{errorMessage(problem, locale)}</p>}
    {selected && !review && <p role="alert" className="form-status error">{errorMessage("coach_invalid", locale)}</p>}
    {selected && review && openFeedback && <button className="review-button coach-rate" type="button" disabled={busy}
      aria-haspopup="dialog" onClick={() => openFeedback(coachReport(selected, replay.data, pid, answer, captureMoment()))}>
      <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 3h16v11H9l-5 4v-4H2zM5 7h10M5 10h7" />
      </svg>
      {uiText(locale, "rateCoach")}
    </button>}
    {selected && review && <CoachResponse key={selected.id} run={selected} players={players} result={players.find(p => p.pid === pid)?.result}
      terranPatch={replay.data.blizzard_map && !replay.data.unscaled && players.length === 2 && twoTeams
        && players.find(p => p.pid === pid)?.race === "Terran" ? replay.data.patch : undefined}
      skill={keys?.skill} answer={answer}
      oldBattleNumbers={hasIllusions && (selected.trackerRevision ?? 1) < 2}
      battles={battles} hz={replay.hz} seconds={replay.data.game_seconds} onTime={seekReview} onBattle={onBattle} />}
    <CoachNotice language={language} />
  </section>;
}
