import { useEffect, useRef, useState } from "react";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { MAX_OPPONENT_STRATEGY_TAGS, type Opponent } from "../../domain/entities/opponent.js";
import type { Race } from "../../domain/value-objects/race.js";
import type { KeyStatus } from "../../shared/ipc/analysis.js";
import type { ApplyTags, TagBridge, TagResult, TagSuggestion } from "../../shared/ipc/strategy-tags.js";
import { errorMessage } from "../analysis/coach-error.js";
import { displayModel, keyFor, money } from "../analysis/providers.js";
import { clock } from "../analysis/replay.js";
import { raceLabel } from "../library/library-data.js";
import { uiText } from "../messages.js";
import { styleEvidence, styleId, styleLabel, taggedReplays } from "./style-tags.js";

type Props = {
  api: TagBridge; locale: AppLanguage; matches: readonly MatchHistoryItem[];
  opponent: Opponent; race: Race; saved: readonly string[]; onApply: ApplyTags;
};

export function ReplayTagPicker(props: Props) {
  const { locale, opponent, race, matches } = props;
  const games = taggedReplays(matches, opponent.id, race);
  const [selected, select] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const game = games.find(item => item.id === selected);
  const visible = !!game;
  useEffect(() => {
    const node = dialog.current;
    if (node && visible) node.showModal();
    return () => node?.close();
  }, [visible]);
  return <>
    <button className="tag-open" type="button" disabled={!games.length}
      title={uiText(locale, games.length ? "tagBody" : "tagNoReplay")} onClick={() => select(games[0].id)}>
      <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
        <path d="M2 2h7l5 5v6H2zM9 2v5h5M5 8v3l3-1.5z" fill="none" stroke="currentColor" strokeLinejoin="round" />
      </svg>{uiText(locale, "tagReplay")}
    </button>
    {game && <dialog className="tag-dialog" ref={dialog} aria-label={uiText(locale, "tagTitle")}
      onCancel={e => { e.preventDefault(); select(undefined); }}>
      <div className="tag-dialog-header">
        <div>
          <div className="tag-kicker">{uiText(locale, "tagTitle")}</div>
          <h2>{opponent.nickname} <small>· {raceLabel(race, locale)}</small></h2>
        </div>
        <button type="button" className="tag-close" onClick={() => select(undefined)}
          aria-label={uiText(locale, "tagDialogStop")}>×</button>
      </div>
      <TagChoices {...props} key={game.id + locale} matchId={game.id} close={() => select(undefined)}
        choose={(busy: boolean) => <select value={game.id} onChange={event => select(event.target.value)}
          disabled={busy} aria-label={uiText(locale, "tagSelect")}>
          {games.map(m => <option key={m.id} value={m.id}>
            {new Date(m.playedAt).toLocaleString(uiText(locale, "dateLocale"), {
              dateStyle: "medium", timeStyle: "short",
            })} · {m.map ?? "—"} {m.durationSeconds ? " · " + clock(m.durationSeconds) : ""}
          </option>)}
        </select>} />
    </dialog>}
  </>;
}

type ChoiceProps = Props & { matchId: string; close: () => void; choose: (busy: boolean) => React.ReactNode };
function TagChoices({ opponent, race, matchId, api, saved, onApply, locale, close, choose }: ChoiceProps) {
  const [local, setLocal] = useState<TagResult>();
  const [ai, setAI] = useState<TagResult>();
  const [keys, setKeys] = useState<KeyStatus | null>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState<"ai" | "save">();
  const [error, setError] = useState("");
  const [apiError, setApiError] = useState("");
  const [conflict, setConflict] = useState(false);
  const existing = new Set(saved.map(styleId));
  const free = MAX_OPPONENT_STRATEGY_TAGS - saved.length;
  const adding = chosen.filter(id => !existing.has(id));
  const opponentId = opponent.id;
  const tagModel = keys?.tagModel ?? keys?.model;
  const listed = keys?.models.some(m => m.id === tagModel);
  const locked = !keys || !tagModel || !listed || keyFor(keys, tagModel) !== "saved" || keys.offline;
  useEffect(() => {
    let disposed = false;
    api.local({ matchId, opponentId, race }).then(result => {
      if (!disposed) setLocal(result);
    }).catch(reason => {
      if (!disposed) setError(uiText(locale, String(reason).includes("tags_changed") ? "tagMismatch" :
        String(reason).includes("tags_unsupported") ? "tagBadReplay" : "tagFile"));
    });
    api.status().then(result => { if (!disposed) setKeys(result); }).catch(() => {
      if (!disposed) setKeys(null);
    });
    return () => { disposed = true; };
  }, [api, matchId, opponentId, race, locale]);

  async function ask() {
    if (busy || locked || !tagModel || !local || ai) return;
    setBusy("ai");
    setApiError("");
    try {
      setAI(await api.suggest({ matchId, opponentId, race }, locale, tagModel));
    } catch (reason) {
      setApiError(String(reason).includes("tags_changed") ? uiText(locale, "tagMismatch") :
        errorMessage(String(reason), locale));
    } finally { setBusy(undefined); }
  }
  async function apply() {
    if (busy || !adding.length || adding.length > free) return;
    setBusy("save");
    try {
      await onApply(race, saved, adding);
      close();
    } catch { setConflict(true); }
    finally { setBusy(undefined); }
  }
  const option = (item: TagSuggestion) => {
    const present = existing.has(item.id);
    const checked = chosen.includes(item.id);
    const disabled = present || busy === "save" || (!checked && adding.length >= free);
    return <label className="tag-choice" key={item.id} data-present={present} data-selected={checked}>
      <input type="checkbox" checked={checked || present} disabled={disabled}
        onChange={() => setChosen(tags => checked ? tags.filter(tag => tag !== item.id) : [...tags, item.id])} />
      <span><strong>{styleLabel("@" + item.id, locale)}</strong>
        {present && <small>{uiText(locale, "tagExisting")}</small>}
        <span>{item.reason ?? styleEvidence(item.id, locale)}{item.count !== undefined && " · " + item.count}</span>
      </span>
      <time>{clock(item.second)}</time>
    </label>;
  };
  return <>
    <div className="tag-dialog-body">
      {choose(!!busy)}
      <p>{uiText(locale, "tagBody")}</p>
      {saved.length > 0 && <div className="tag-saved">
        <span>{uiText(locale, "tagManual")}</span>
        {saved.map((tag,i) => <b key={i}>{styleLabel(tag, locale)}</b>)}
      </div>}
      <section>
        <h3>{uiText(locale, "tagSource")}</h3>
        {error ? <p role="alert">{error}</p> : !local ? <p role="status">{uiText(locale, "tagBusy")}</p>
          : local.suggestions.length ? local.suggestions.map(option) : <p>{uiText(locale, "tagEmpty")}</p>}
      </section>
      {local && <section className="tag-coach">
        <div className="tag-coach-header">
          <h3>{uiText(locale, "aiCoach")}</h3>
          {keys && tagModel && <small>{displayModel(tagModel, keys.models)}</small>}
        </div>
        {ai ? <>
          {ai.suggestions.length ? ai.suggestions.map(option) : <p>{uiText(locale,"tagModelEmpty")}</p>}
          {ai.usage && <p>{ai.usage.total ?? "—"} {uiText(locale, "tagTokens")}
            {" · " + money(ai.usage.billedUsd ?? ai.usage.estimatedUsd, ai.usage.billedUsd == null)}</p>}
          {ai.tracked === false && <p role="alert">{uiText(locale, "coachLostUsage")}</p>}
        </> : <>
          <p>{uiText(locale, !locked ? "tagAIHelp" : keys === undefined ? "tagWaiting" : keys?.offline ? "tagCoachOff" : keys && !listed ? "apiNoCatalog" : "tagNoKey")}</p>
          <button type="button" className="tag-ask" onClick={() => void ask()} disabled={locked || !!busy || free <= 0}>
            <span aria-hidden="true">✦</span> {uiText(locale, busy === "ai" ? "tagWait" : "tagAI")}
          </button>
          {apiError && <p role="alert">{apiError}</p>}
        </>}
      </section>}
    </div>
    <div className="tag-dialog-footer">
      {conflict ? <span role="alert">{uiText(locale, "tagConflict")}</span> : free <= 0 ?
        <span>{uiText(locale, "tagLimit")}</span> : <span>{uiText(locale, "tagChoices")} <b>{adding.length}</b> · {uiText(locale, "tagSlots")} {free}</span>}
      <button type="button" disabled={conflict || !adding.length || adding.length > free || !!busy}
        className="tag-confirm" onClick={() => void apply()}>
        {uiText(locale, busy === "save" ? "tagSaving" : "tagAddSelected")}
      </button>
    </div>
  </>;
}
