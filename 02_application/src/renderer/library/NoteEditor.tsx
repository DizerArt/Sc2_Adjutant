import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import type { Opponent } from "../../domain/entities/opponent.js";
import { MAX_OPPONENT_NOTE_LENGTH, MAX_OPPONENT_NOTES } from "../../domain/entities/opponent.js";
import { normalizeRace, RACES, type Race } from "../../domain/value-objects/race.js";
import type { BuildRace, NoteContent, NoteVersion } from "../../shared/ipc/notebook.js";
import { formatOpponentDisplayName } from "../components/OpponentRaceProfile.js";
import { BuildTimeline } from "./BuildTimeline.js";
import { buildRaces, limitSteps } from "./build-plan.js";
import { playerNotes, raceLabel, type MapRecord, type PlayerNote } from "./library-data.js";
import { NoteTable } from "./NoteTable.js";
import { newGrid, validGrid } from "./note-grid.js";
import { LibraryIcon } from "./LibraryIcon.js";

type PlayerDraft = { kind: "player"; opponentId: string; race: Race; text: string; original?: PlayerNote };
export type Draft = PlayerDraft | NoteContent;
export type Edit = { draft: Draft; previous?: NoteVersion };
type Props = {
  draft: Draft; existing: boolean; locale: AppLanguage; busy: boolean; warning?: string;
  players: readonly Opponent[]; maps: MapRecord[];
  change: (draft: Draft) => void; save: () => void; close: () => void; confirmDiscard: boolean;
};

export function invalidReason(draft: Draft, players: readonly Opponent[], locale: AppLanguage) {
  if (draft.kind === "note") {
    if (draft.table && !validGrid(draft.table, draft.headers)) return uiText(locale, "checkTheTableSize");
    return;
  }
  if (draft.kind === "player") {
    const player = players.find(p => p.id === draft.opponentId);
    if (!player) return uiText(locale, "selectAPlayerFromKnownOpponents");
    const count = playerNotes(player).filter(note => (note.race ?? "Unknown") === draft.race).length;
    if (!draft.original && count >= MAX_OPPONENT_NOTES) return uiText(locale, "thisGroupHas5NotesEditAnExisting");
  } else if (!draft.title.trim()) {
    return draft.kind === "map" ? (uiText(locale, "enterAMapName")) :
      (uiText(locale, "nameTheBuild"));
  }
  if (draft.kind === "build" && draft.steps.length) {
    if (draft.steps.length > limitSteps) return uiText(locale, "tooManySteps");
    if (draft.steps.some(s => s.count < 1)) return uiText(locale, "enterACount");
    if (draft.steps.some(s => s.item === "action" && !s.comment.trim()))
      return uiText(locale, "selectTheFlagAndDescribeTheAction");
    return;
  }
  if (!draft.text.trim()) return draft.kind === "build" ? (uiText(locale, "addAStepOrDescription")) :
    (uiText(locale, "enterANote"));
}

export function NoteEditor({ draft, existing, locale, busy, warning, players, maps, change, save, close, confirmDiscard }: Props) {
  const max = draft.kind === "player" ? MAX_OPPONENT_NOTE_LENGTH : 16000;
  const reason = invalidReason(draft, players, locale);
  const title = draft.kind === "note" ? (uiText(locale, "note")) : draft.kind === "build" ? (uiText(locale, "buildOrderNote")) : draft.kind === "map"
    ? (uiText(locale, "mapNote")) : (uiText(locale, "playerNote"));
  return <section className="library-panel note-editor" data-kind={draft.kind}>
    <header className="library-heading">
      <h2><LibraryIcon name={draft.kind === "map" ? "maps" : draft.kind} />{title}</h2>
      <div className="lib-actions">
        <button type="button" className={"lib-button" + (confirmDiscard ? " lib-danger" : "")}
          disabled={busy} onClick={close}>
          {confirmDiscard ? (uiText(locale, "discardChanges")) : (uiText(locale, "cancel"))}</button>
        <button type="button" className="lib-button lib-primary save-note" disabled={busy || !!reason} onClick={save}>
          {busy ? "…" : (uiText(locale, "save"))}
        </button>
      </div>
    </header>
    {(warning || reason) && <small className={warning ? "lib-error" : "lib-muted"} role="status">{warning || reason}</small>}
    <fieldset className="note-fields" disabled={busy}>
      <div className="note-inputs">
        {draft.kind === "note" ? <>
          <label>{uiText(locale, "title")}
            <input maxLength={120} value={draft.title} placeholder={uiText(locale, "untitled")}
              onChange={event => change({...draft, title:event.target.value})} />
          </label>
          {!draft.table && <button className="lib-button add-table" type="button" onClick={() => change({...draft,table:newGrid()})}>
            <LibraryIcon name="table" />{uiText(locale, "addTable")}</button>}
        </> : draft.kind === "player" ? <>
          <label>{uiText(locale, "player")}
            <select disabled={existing} value={draft.opponentId} onChange={event => {
              const opponentId = event.target.value;
              change({ ...draft, opponentId, race: normalizeRace(players.find(p => p.id === opponentId)?.race) });
            }}>
              <option value="">{uiText(locale, "choosePlayer")}</option>
              {players.map(p => <option key={p.id} value={p.id}>
                {formatOpponentDisplayName(p)}{p.battleTag && " · " + p.battleTag}
              </option>)}
            </select>
          </label>
          <label>{uiText(locale, "race")}
            <select disabled={existing} value={draft.race} onChange={event => change({ ...draft, race: normalizeRace(event.target.value) })}>
              {RACES.map(race => <option key={race} value={race}>
                {race === "Unknown" ? (uiText(locale, "general")) : raceLabel(race, locale)}
              </option>)}
            </select>
          </label>
        </> : <>
          <label>{draft.kind === "map" ? (uiText(locale, "map")) : (uiText(locale, "buildName"))}
            <input maxLength={120} value={draft.title} list={draft.kind === "map" ? "note-maps" : undefined}
              onChange={e => change({ ...draft, title: e.target.value })}
              placeholder={draft.kind === "map" ? "Blackrock LE" : (uiText(locale, "eGTvzEarlyPush"))} />
          </label>
          {draft.kind === "map" ? <datalist id="note-maps">{maps.filter(m => m.id).map(m => <option key={m.id} value={m.title} />)}</datalist> :
            <label>{uiText(locale, "race")}
              <select value={draft.race} disabled={draft.steps.some(step => step.item !== "action")}
                title={uiText(locale, "chooseARaceBeforeAddingUnitsStructuresAnd")}
                onChange={e => change({ ...draft, race: e.target.value as BuildRace })}>
                {buildRaces.map(race => <option key={race} value={race}>{raceLabel(race, locale)}</option>)}
              </select>
            </label>}
        </>}
      </div>
      {draft.kind === "note" && draft.table && <NoteTable rows={draft.table} headers={draft.headers} locale={locale}
        change={(table, headers) => change({ ...draft, table, headers })} />}
      {draft.kind === "build" && <BuildTimeline build={draft} locale={locale} onChange={steps => change({ ...draft, steps })} />}
      <label className="note-copy">
        <span>{draft.kind === "build" ? (uiText(locale, "buildNotes")) : (uiText(locale, "noteText"))}
          <small>{draft.text.length} / {max}</small></span>
        <textarea value={draft.text} maxLength={max} rows={draft.kind === "map" || (draft.kind === "note" && !draft.table) ? 9 : 3}
          onChange={e => change({ ...draft, text: e.target.value })} />
      </label>
    </fieldset>
  </section>;
}
