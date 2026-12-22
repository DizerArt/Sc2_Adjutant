import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { useEffect, useMemo, useState } from "react";
import type { Opponent } from "../../domain/entities/opponent.js";
import type { BuildRace, NoteEntry, NoteVersion } from "../../shared/ipc/notebook.js";
import { formatOpponentDisplayName } from "../components/OpponentRaceProfile.js";
import { NoteTable } from "./NoteTable.js";
import { newGrid } from "./note-grid.js";
import { LibraryIcon } from "./LibraryIcon.js";
import { type Draft, type Edit, NoteEditor, invalidReason } from "./NoteEditor.js";
import { BuildTimeline } from "./BuildTimeline.js";
import { itemLabel } from "./build-plan.js";
import { mapKey, notedPlayers, raceLabel, searchKey, type MapRecord, type PlayerNote } from "./library-data.js";

type Group = Draft["kind"];
const groups: Group[] = ["player", "map", "build", "note"];
const names = { note: ["Notes", "Заметки", "Notizen"], player: ["Players", "Игроки", "Spieler"], map: ["Maps", "Карты", "Karten"], build: ["Builds", "Билды", "Builds"] };
const empty = {
  note: ["Create a blank note or a table.", "Создайте пустую заметку или таблицу.", "Erstelle eine leere Notiz oder eine Tabelle."],
  player: ["Only opponents with notes appear here.", "Здесь появятся только игроки с заметками.", "Hier erscheinen nur Gegner mit Notizen."],
  map: ["Keep scouting routes and map-specific ideas here.", "Здесь можно записать маршруты разведки и особенности карт.", "Halte hier Scouting-Routen und Ideen für die Karte fest."],
  build: ["Plan a build on the timeline.", "Составьте первый билд на шкале времени.", "Plane einen Build auf der Zeitleiste."],
};

type Props = {
  locale: AppLanguage; players: readonly Opponent[]; maps: MapRecord[]; notes: NoteEntry[]; race: BuildRace;
  requested?: MapRecord; copied?: NoteEntry; onRequested: () => void;
  onPlayer: (id: string) => void; onMap: (id: string) => void; onPlayerChanged: (player: Opponent) => void;
  onNoteChanged: (id: string, entry?: NoteEntry) => void;
};

const version = ({id, revision}: NoteEntry): NoteVersion => ({id, revision});

function noteMatches(note: NoteEntry, search: string) {
  const {content} = note;
  const query = searchKey(search);
  return !query || [content.title, content.text].some(v => searchKey(v).includes(query)) ||
    (content.kind === "note" && (content.headers?.some(name => searchKey(name).includes(query)) ||
      content.table?.some(row => row.some(cell => searchKey(cell).includes(query))))) ||
    (content.kind === "build" && (searchKey(content.race).includes(query) || content.steps.some(step =>
      [step.comment, itemLabel(step.item, "ru"), itemLabel(step.item, "en"), itemLabel(step.item, "de")].some(v => searchKey(v).includes(query)))));
}

export function Notebook({ locale, players, maps, notes, race, requested, copied, onRequested, onMap, onPlayer, onPlayerChanged, onNoteChanged }: Props) {
  const [group, setGroup] = useState<Group>("player");
  const [query, setQuery] = useState("");
  const [id, setId] = useState("");
  const [edit, setEdit] = useState<Edit>();
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [deleting, setDeleting] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const known = useMemo(() => notedPlayers(players, ""), [players]);
  const people = query ? notedPlayers(players, query) : known;
  const entries = useMemo(() => notes.filter(row => row.content.kind === group && noteMatches(row, query))
    .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)), [notes, group, query]);
  const target = people.find(p => p.player.id === id) ?? people[0];
  const entry = entries.find(n => n.id === id) ?? entries[0];
  const selected = group === "player" ? target?.player.id : entry?.id;
  const count = (kind: Group) => kind === "player" ? known.length : notes.filter(n => n.content.kind === kind).length;

  function select(kind: Group, key = "") {
    if (kind !== group || !key) setQuery("");
    setId(key);
    setGroup(kind);
    setDeleting("");
    setError("");
  }
  function begin(draft: Draft, previous?: NoteVersion) {
    setEdit({draft, previous});
    setError("");
    setDeleting("");
    setDiscard(false);
    setDirty(false);
  }
  function create(table = false) {
    if (group === "player") begin({kind: "player", opponentId: "", race: "Unknown", text: ""});
    else if (group === "note") begin({kind:"note",title:"",text:"",table:table ? newGrid() : undefined});
    else if (group === "map") begin({kind: "map", title: "", text: ""});
    else begin({kind: "build", title: "", text: "", race, steps: []});
  }

  useEffect(() => {
    if (copied) {
      // Retain a draft that was open when the user clicked Add build.
      select("build", copied.id);
      setQuery("");
      if (edit) setError(uiText(locale, "buildSavedFinishThisNoteToOpenIt"));
      onRequested();
      return;
    }
    if (!requested) return;
    if (edit) {
      setError(uiText(locale, "saveOrCloseTheCurrentDraftFirst"));
    } else {
      select("map", requested.notes[0]?.id);
      setQuery("");
      if (!requested.notes.length) begin({kind:"map", title:requested.title, text:""});
    }
    onRequested();
  }, [requested, copied]);

  async function mutate(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await operation();
      setEdit(undefined);
      setDeleting("");
    } catch (reason) {
      setError(String(reason).includes("note_conflict")
        ? (uiText(locale, "thisNoteChangedReopenItBeforeEditing"))
        : (uiText(locale, "couldNotSaveYourChangesTryAgain")));
    } finally { setBusy(false); }
  }
  async function save() {
    if (!edit || invalidReason(edit.draft, players, locale)) return;
    const {draft, previous} = edit;
    const api = window.sc2Assistant!;
    if (draft.kind === "player") {
      const input = { opponentId: draft.opponentId, note: draft.text.trim(),
        race: draft.race === "Unknown" ? undefined : draft.race };
      const saved = draft.original ?
        await api.editOpponentNote!({ ...input, noteIndex: draft.original.index, expectedNote: draft.original.text }) :
        await api.addOpponentNote(input);
      onPlayerChanged(saved.opponent);
      select("player", saved.opponent.id);
    } else {
      const saved = await api.notebook!.save(draft, previous);
      onNoteChanged(saved.id, saved);
      select(saved.content.kind, saved.id);
    }
    setQuery("");
  }
  async function removePlayerNote(player: Opponent, note: PlayerNote) {
    const saved = await window.sc2Assistant!.removeOpponentNote({
      opponentId: player.id, noteIndex: note.index, expectedNote: note.text, race: note.race,
    });
    onPlayerChanged(saved.opponent);
  }
  async function remove(entry: NoteEntry) {
    await window.sc2Assistant!.notebook!.remove(version(entry));
    onNoteChanged(entry.id);
  }

  function actions(key: string, startEdit: () => void, erase: () => Promise<void>) {
    return <div className="lib-actions">
      {deleting === key ? <>
        <button type="button" className="lib-button" disabled={busy} onClick={() => setDeleting("")}>{uiText(locale, "cancel")}</button>
        <button type="button" className="lib-button lib-danger" disabled={busy} onClick={() => void mutate(erase)}>
          {uiText(locale, "confirmDeletion")}</button>
      </> : <>
        <button type="button" className="lib-button" disabled={busy} onClick={startEdit}>
          <LibraryIcon name="edit" />{uiText(locale, "edit")}</button>
        <button type="button" className="lib-button lib-danger" disabled={busy} aria-label={uiText(locale, "deleteNote")}
          title={uiText(locale, "deleteNote")} onClick={() => setDeleting(key)}><LibraryIcon name="remove" /></button>
      </>}
    </div>;
  }

  if (edit) return <NoteEditor draft={edit.draft} existing={!!edit.previous || (edit.draft.kind === "player" && !!edit.draft.original)}
    locale={locale} players={players} maps={maps} warning={error} busy={busy} confirmDiscard={discard}
    change={draft => { setEdit({...edit, draft}); setDirty(true); setDiscard(false); setError(""); }}
    close={() => {
      if (dirty && !discard) { setDiscard(true); return; }
      setEdit(undefined); setError("");
    }} save={() => void mutate(save)} />;

  const canCreate = group !== "player" || !!players.length;
  const addLabel = group === "build" ? (uiText(locale, "newBuild")) : (uiText(locale, "newNote"));
  return <section className="library-space notebook">
    <aside className="library-panel library-index">
      <div className="library-heading">
        <h2><LibraryIcon name="notes" />{uiText(locale, "notes")}</h2>
      </div>
      <div className="library-choice note-groups">
        {groups.map(key => <button key={key} type="button" data-group={key} aria-pressed={group === key} onClick={() => select(key)}>
          {names[key][localeIndex(locale)]} <small>{count(key)}</small>
        </button>)}
      </div>
      <div className="note-create">
        <button type="button" className="lib-button lib-primary create-note" onClick={() => create()} disabled={!canCreate || busy}>
          <LibraryIcon name="add" />{group === "note" ? (uiText(locale, "note")) : addLabel}</button>
        {group === "note" && <button type="button" className="lib-button create-table" onClick={() => create(true)} disabled={busy}>
          <LibraryIcon name="table" />{uiText(locale, "table")}</button>}
      </div>
      <label className="library-search"><LibraryIcon name="search" />
        <input type="search" value={query} onChange={event => { setQuery(event.target.value); setDeleting(""); }}
          placeholder={uiText(locale, "searchNotes")} aria-label={uiText(locale, "searchNotes")} />
      </label>
      <div className="library-scroll">
        {group === "player" ? people.map(({player,notes}) => <button key={player.id} type="button" className="note-pick"
          aria-pressed={selected === player.id} onClick={() => select("player", player.id)}>
          <strong>{formatOpponentDisplayName(player)}<b>{notes.length}</b></strong>
          <small>{player.battleTag || notes[0].text}</small>
        </button>) : entries.map(({id, content}) => <button key={id} type="button" className="note-pick"
          aria-pressed={id === selected} onClick={() => select(group, id)}>
          <strong>{content.kind === "note" && <LibraryIcon name={content.table ? "table" : "note"} />}
            {content.title || (uiText(locale, "untitled"))}</strong>
          <small>{content.kind === "build" ? raceLabel(content.race, locale) + " · " +
            (uiText(locale, "stepsLabel")) + " " + content.steps.length : content.kind === "note" && content.table ?
            (uiText(locale, "table")) + " · " + content.table.length + " × " + content.table[0].length :
            content.text || (uiText(locale, "emptyNote"))}</small>
        </button>)}
      </div>
    </aside>
    <article key={selected || group} className="library-panel note-reader">
      {error && <p role="alert" className="lib-error">{error}</p>}
      {group === "player" && target ? <>
        <div className="library-heading">
          <h2>{formatOpponentDisplayName(target.player)}</h2>
          <button type="button" className="lib-button" onClick={() => onPlayer(target.player.id)}>
            {uiText(locale, "profile")}<LibraryIcon name="next" /></button>
        </div>
        <div className="library-heading">
          <span>{target.player.battleTag}</span>
          <button className="lib-button" type="button" onClick={() => begin({kind:"player", opponentId:target.player.id, race:target.player.race, text:""})}>
            <LibraryIcon name="add" />{uiText(locale, "addToPlayer")}</button>
        </div>
        {target.notes.map(note => {
          const key = target.player.id + "/" + note.race + "/" + note.index;
          return <section className="player-memo" key={key}>
            <div className="library-heading">
              <strong>{note.race ? raceLabel(note.race, locale) : (uiText(locale, "general"))}</strong>
              {actions(key, () => begin({kind:"player", opponentId:target.player.id, race:note.race ?? "Unknown", text:note.text, original:note}),
                () => removePlayerNote(target.player, note))}
            </div>
            <p className="note-body">{note.text}</p>
          </section>;
        })}
      </> : entry ? <>
        <div className="library-heading">
          <h2>{entry.content.title || (uiText(locale, "untitled"))}</h2>
          {actions(entry.id, () => begin(entry.content, version(entry)), () => remove(entry))}
        </div>
        <div className="library-heading">
          <span>{new Date(entry.updatedAt).toLocaleString(uiText(locale, "dateLocale"))}</span>
          {entry.content.kind === "map" ?
            <button type="button" className="lib-button" onClick={() => onMap(mapKey(entry.content.title))}>
              <LibraryIcon name="maps" />{uiText(locale, "mapStatistics")}</button> :
            entry.content.kind === "build" ? <strong>{raceLabel(entry.content.race, locale)}</strong> : null}
        </div>
        {entry.content.kind === "note" && entry.content.table && <NoteTable rows={entry.content.table} headers={entry.content.headers} locale={locale} />}
        {entry.content.kind === "note" && !entry.content.table && !entry.content.text &&
          <p className="lib-muted">{uiText(locale, "emptyNote")}</p>}
        {entry.content.kind === "build" && entry.content.steps.length > 0 && <BuildTimeline build={entry.content} locale={locale} />}
        {entry.content.text && <p className="note-body">{entry.content.text}</p>}
      </> : <div className="library-empty">
        <LibraryIcon name={group === "map" ? "maps" : group} />
        <h3>{query ? (uiText(locale, "noMatchingNotes")) : names[group][localeIndex(locale)]}</h3>
        <p>{!canCreate ? (uiText(locale, "yourFirstMatchWillAddAnOpponent"))
          : query ? (uiText(locale, "tryADifferentSearch")) : empty[group][localeIndex(locale)]}</p>
      </div>}
    </article>
  </section>;
}
