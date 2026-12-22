import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { useEffect, useState } from "react";
import type { BuildChoice, BuildNote, NoteEntry } from "../../shared/ipc/notebook.js";
import { CatalogIcon } from "../analysis/UnitIcon.js";
import { itemLabel } from "./build-plan.js";
import { LibraryIcon } from "./LibraryIcon.js";
import { raceLabel } from "./library-data.js";

type Props = {
  matchId: string; replayPath: string; map: string; date: string; locale: AppLanguage;
  onSaved: (saved: NoteEntry) => void;
};

export function copiedBuild(player: BuildChoice, map: string, date: string): BuildNote {
  const title = [player.name, map, date].filter(Boolean).join(" · ");
  return { kind:"build", race:player.race, text:"", title:Array.from(title).slice(0,120).join(""), steps:player.steps };
}

export function MatchBuildPicker({ matchId, replayPath, map, date, locale, onSaved }: Props) {
  const [choices, setChoices] = useState<BuildChoice[]>();
  const [saving, setSaving] = useState<number>();
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const api = window.sc2Assistant?.notebook;
    if (!api) { setError("build_failed"); return; }
    void api.matchBuilds({matchId, replayPath}).then(data => {
      if (current) setChoices(data);
    }, reason => {
      if (current) setError(String(reason));
    });
    return () => { current = false; };
  }, [matchId, replayPath, retry]);

  async function save(player: BuildChoice) {
    if (saving !== undefined || !player.steps.length || player.tooLong) return;
    setSaving(player.pid);
    setError(undefined);
    try {
      const entry = await window.sc2Assistant!.notebook!.save(copiedBuild(player, map, date));
      onSaved(entry);
    } catch { setError("save_failed"); setSaving(undefined); }
  }
  const problem = error === "save_failed" ? (uiText(locale, "couldNotSaveThisBuildChooseAgain")) :
    error?.includes("replay_ambiguous") ? (uiText(locale, "multipleFilesMatchTheReplayName")) :
      error?.includes("replay_missing") ? (uiText(locale, "replayFileNotFound")) :
        (uiText(locale, "couldNotReadProductionFromTheReplay"));

  return <section className="match-details-section copy-build-panel" aria-live="polite">
    <h4>{uiText(locale, "whoseBuildDoYouWantToSave")}</h4>
    {error && <div className="copy-build-error" role="alert">{problem}
      {!choices && <button className="ghost-button" type="button" onClick={() => {
        setError(undefined); setRetry(n => n+1);
      }}>{uiText(locale, "retry")}</button>}
    </div>}
    {!choices && !error && <p>{uiText(locale, "readingProductionFromTheReplay")}</p>}
    {choices && !choices.length && <p>{uiText(locale, "noIdentifiedPlayerRaces")}</p>}
    {choices && choices.length > 0 && <>
      <div className="build-players">
        {choices.map(player => {
          const preview = player.steps.filter(s => !["SCV","Drone","Probe","MULE"].includes(s.item)).slice(0,6);
          const stats = player.tooLong ? (uiText(locale, "buildExceedsTheEditorLimit")) :
            !player.steps.length ? (uiText(locale, "noCompletedOrders")) :
              (uiText(locale, "steps")) + player.steps.length +
              (player.measured ? " · SC2 " + player.measured : "") +
              (player.estimated ? (uiText(locale, "estimated")) + player.estimated : "");
          return <button type="button" key={player.pid} data-copy-pid={player.pid}
            disabled={saving !== undefined || player.tooLong || !player.steps.length}
            onClick={() => void save(player)}>
            <strong>{player.name}<small>{raceLabel(player.race,locale)}</small></strong>
            <span className="copy-preview">
              {preview.map(({item},i) => <span key={i} title={itemLabel(item,locale)}><CatalogIcon name={item} /></span>)}
            </span>
            <span>{saving === player.pid ? (uiText(locale, "saving")) : stats}</span>
            <LibraryIcon name="next" />
          </button>;
        })}
      </div>
      <p>{uiText(locale, "selectAPlayerToSaveCompletedOrdersIn")}</p>
    </>}
  </section>;
}
