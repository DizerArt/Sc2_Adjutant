import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { useEffect, useMemo, useState } from "react";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { Opponent } from "../../domain/entities/opponent.js";
import type { Race } from "../../domain/value-objects/race.js";
import type { MapMark, NoteEntry } from "../../shared/ipc/notebook.js";
import { groupMaps, type MapRecord } from "./library-data.js";
import { MapDirectory } from "./MapDirectory.js";
import { Notebook } from "./Notebook.js";

type View = "maps" | "notes";
export type LibraryTarget = {kind: "map"; id: string} | {kind: "build"; entry: NoteEntry};
type Props = {
  target?: LibraryTarget; onTargetHandled?: () => void;
  view?: View; locale: AppLanguage; race?: Race;
  matches: readonly MatchHistoryItem[];
  players: readonly Opponent[];
  onView: (view: View) => void;
  onPlayer: (id: string) => void;
  onPlayerChanged: (player: Opponent) => void;
  onMatch: (item: MatchHistoryItem) => void;
};

export function Library({ view, target, onTargetHandled, locale, race, matches, players, onView, onMatch, onPlayer, onPlayerChanged }: Props) {
  const [notes, setNotes] = useState<NoteEntry[]>();
  const [marks, setMarks] = useState<MapMark[]>([]);
  const [error, setError] = useState(false);
  const [mapId, setMapId] = useState<string | null>(null);
  const [requested, setRequested] = useState<MapRecord>();
  const [copied, setCopied] = useState<NoteEntry>();
  const maps = useMemo(() => notes ? groupMaps(matches, marks, notes) : [], [matches, marks, notes]);
  const active = !!view;

  useEffect(() => {
    if (!active || notes || error) return;
    let cancelled = false;
    const api = window.sc2Assistant?.notebook;
    if (!api) { setError(true); return; }
    void Promise.all([api.list(), api.marks()]).then(([saved, flags]) => {
      if (!cancelled) { setNotes(saved); setMarks(flags); }
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [active, notes, error]);

  useEffect(() => {
    if (!target || !notes) return;
    if (target.kind === "map") setMapId(target.id);
    else {
      const entry = target.entry;
      // The library may have loaded before or after the import committed.
      setNotes(old => [entry, ...old!.filter(n => n.id !== entry.id)]);
      setCopied(entry);
    }
    onTargetHandled?.();
  }, [target, notes, onTargetHandled]);

  async function mark(mark: MapMark) {
    const saved = await window.sc2Assistant!.notebook!.mark(mark);
    setMarks(prev => [...prev.filter(row => row.id !== saved.id), saved]);
  }

  if (!notes) return !view ? null : <div className="library-view library-empty">
    {error ? <>
      <p className="lib-error">{uiText(locale, "couldNotOpenTheLocalNotebook")}</p>
      <button type="button" className="lib-button" onClick={() => setError(false)}>{uiText(locale, "retry")}</button>
    </> : (uiText(locale, "loading"))}
  </div>;

  // The app switches to Current Match automatically. Keep the editor mounted
  // so an unsaved timeline survives that navigation and a return to Notes.
  return <>
    {view === "maps" && <div className="library-view">
      <MapDirectory locale={locale} maps={maps} selected={mapId} onSelect={setMapId} onMatch={onMatch} onMark={mark}
        onNotes={map => { setRequested(map); onView("notes"); }} />
    </div>}
    <div className="library-view" hidden={view !== "notes"}>
      <Notebook locale={locale} players={players} maps={maps} notes={notes} onPlayer={onPlayer} onPlayerChanged={onPlayerChanged}
        race={race === "Protoss" || race === "Zerg" ? race : "Terran"}
        requested={requested} copied={copied} onRequested={() => {setRequested(undefined); setCopied(undefined);}}
        onMap={id => { setMapId(id); onView("maps"); }}
        onNoteChanged={(id, entry) => setNotes(prev => {
          const rest = prev!.filter(n => n.id !== id);
          return entry ? [entry, ...rest] : rest;
        })} />
    </div>
  </>;
}
