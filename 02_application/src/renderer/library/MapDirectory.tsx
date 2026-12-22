import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { useEffect, useState } from "react";
import type { MatchHistoryItem } from "../../application/use-cases/list-match-history.js";
import type { MapMark } from "../../shared/ipc/notebook.js";
import { normalizeRace, type Race } from "../../domain/value-objects/race.js";
import { formatOpponentDisplayName } from "../components/OpponentRaceProfile.js";
import { clock } from "../analysis/replay.js";
import { LibraryIcon } from "./LibraryIcon.js";
import { matchups, raceLabel, score, searchKey, type MapRecord } from "./library-data.js";

type Props = {
  locale: AppLanguage;
  maps: MapRecord[];
  selected: string | null;
  onSelect: (id: string) => void;
  onMark: (mark: MapMark) => Promise<void>;
  onNotes: (map: MapRecord) => void;
  onMatch: (item: MatchHistoryItem) => void;
};

function MapPreview({ hash }: { hash?: string }) {
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    const api = window.sc2Assistant?.analysis;
    if (!hash || !api) return;
    let url = "", active = true;
    void api.map(hash).then(data => {
      if (!active) return;
      url = URL.createObjectURL(new Blob([data], { type: "image/png" }));
      setPreview(url);
    }).catch(() => { /* An unknown terrain must not prevent access to the games. */ });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [hash]);
  return <div className="map-preview" aria-hidden="true">
    {preview ? <img alt="" src={preview} draggable={false} onError={() => setPreview(undefined)} /> : <LibraryIcon name="maps" />}
  </div>;
}

const resultName = {
  win: ["Win", "Победа", "Sieg"], loss: ["Loss", "Поражение", "Niederlage"], unknown: ["Unknown", "Нет итога", "Unbekannt"],
};
const percent = (n: number | null) => n === null ? "—" : n + "%";

function MapReport({ map, locale, onMatch, onNotes }: Pick<Props, "locale" | "onMatch" | "onNotes"> & { map: MapRecord }) {
  const [race, setRace] = useState<Race>();
  const { games, wins, losses, unknown, winRate } = score(map.matches);
  const items = map.matches.filter(row => !race || normalizeRace(row.match.opponentRace) === race);
  const dates = new Intl.DateTimeFormat(uiText(locale, "dateLocale"), { dateStyle: "short", timeStyle: "short" });
  return <article className="map-report library-panel" data-map={map.id} data-struck={map.struck}>
    <div className="map-summary">
      <MapPreview hash={map.image} />
      <div>
        <div className="library-heading">
          <h2>{map.title || (uiText(locale, "unknownMap"))}</h2>
          {map.id && <button className="lib-button" type="button" onClick={() => onNotes(map)}>
            <LibraryIcon name="notes" />{map.notes.length ? (uiText(locale, "notes")) + " · " + map.notes.length : (uiText(locale, "addNote"))}
          </button>}
        </div>
        {(map.pinned || map.struck) && <div className="map-flags">
          {map.pinned && <span><LibraryIcon name="pin" />{uiText(locale, "ladder")}</span>}
          {map.struck && <span><LibraryIcon name="strike" />{uiText(locale, "vetoed")}</span>}
        </div>}
        <div className="map-metrics">
          <div>{uiText(locale, "games")}<b>{games}</b></div>
          <div>{uiText(locale, "wins")}<b className="lib-win">{wins}</b></div>
          <div>{uiText(locale, "matchesLost")}<b className="lib-loss">{losses}</b></div>
          <div>{uiText(locale, "winRate")}<b>{percent(winRate)}</b></div>
        </div>
        {!!unknown && <small>{uiText(locale, "unresolvedExcludedFromWinRate")} · {unknown}</small>}
      </div>
    </div>
    <div className="library-heading">
      <h3>{uiText(locale, "byOpponentRace")}</h3>
      <button className="lib-link" type="button" aria-pressed={!race} onClick={() => setRace(undefined)}>
        {uiText(locale, "allRaces")}</button>
    </div>
    <div className="map-matchups">
      {matchups(map.matches).map(row => <button key={row.race} type="button" data-race={row.race}
        disabled={!row.games} aria-pressed={race === row.race} onClick={() => setRace(race === row.race ? undefined : row.race)}>
        <span>{raceLabel(row.race, locale)}<strong>{percent(row.winRate)}</strong></span>
        <span className="race-bar"><i style={{width: (row.winRate ?? 0) + "%"}} /></span>
        <span><small>{uiText(locale, "games")} · {row.games}</small>
          <small><b className="lib-win">{row.wins}{uiText(locale, "winLetter")}</b> / <b className="lib-loss">{row.losses}{uiText(locale, "lossLetter")}</b></small>
        </span>
      </button>)}
    </div>
    <div className="library-heading map-history-heading">
      <h3>{uiText(locale, "matchHistory")} · {items.length}</h3>
      {race && <button type="button" className="lib-link" onClick={() => setRace(undefined)}>{raceLabel(race, locale)} ×</button>}
    </div>
    {!games && <p className="lib-muted">{uiText(locale, "noRecordedMatchesOnThisMapYet")}</p>}
    <div className="map-game-list">
      {items.map(item => {
        const { match, opponent } = item;
        const name = opponent ? formatOpponentDisplayName(opponent) : (uiText(locale, "unknownOpponent"));
        const race = normalizeRace(match.opponentRace);
        const date = new Date(match.playedAt);
        return <button className="map-game" type="button" key={match.id} data-match={match.id}
          onClick={() => onMatch(item)} title={uiText(locale, "openMatchStatistics")}>
          <time dateTime={match.playedAt}>{Number.isNaN(date.getTime()) ? "—" : dates.format(date)}</time>
          <span className="map-opponent"><i data-race={race} title={raceLabel(race, locale)}>{race === "Unknown" ? "?" : race[0]}</i>
            <strong>{name}</strong></span>
          <span className="map-matchup">{match.playerRace?.[0] ?? "?"}v{race === "Unknown" ? "?" : race[0]}</span>
          <span>{match.durationSeconds == null ? "—" : clock(match.durationSeconds)}</span>
          <b data-result={match.result}>{(resultName[match.result] ?? resultName.unknown)[localeIndex(locale)]}</b>
          <LibraryIcon name="next" />
        </button>;
      })}
    </div>
  </article>;
}

export function MapDirectory({ locale, maps, selected, onSelect, onMatch, onMark, onNotes }: Props) {
  const [query, setQuery] = useState("");
  const [ladder, setLadder] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const name = (m: MapRecord) => m.title || (uiText(locale, "unknownMap"));
  const visible = maps.filter(map => (!ladder || map.pinned) && searchKey(name(map)).includes(searchKey(query)));
  const map = visible.find(item => item.id === selected) ?? visible[0];
  const pins = maps.filter(m => m.pinned).length;

  async function toggle(m: MapRecord, field: "pinned" | "struck") {
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      await onMark({ id: m.id, pinned: m.pinned, struck: m.struck, [field]: !m[field] });
      if (map) onSelect(map.id);
    } catch { setError(true); }
    finally { setPending(false); }
  }

  return <section className="library-space map-directory">
    <aside className="library-panel library-index">
      <div className="library-heading">
        <h2><LibraryIcon name="maps" />{uiText(locale, "maps")}</h2>
        <span>{uiText(locale, "games")} · {maps.reduce((n, m) => n + m.matches.length, 0)}</span>
      </div>
      <div className="library-choice">
        <button type="button" aria-pressed={!ladder} onClick={() => setLadder(false)}>{uiText(locale, "all")} · {maps.length}</button>
        <button type="button" aria-pressed={ladder} onClick={() => setLadder(true)}><LibraryIcon name="pin" />{uiText(locale, "ladder")} · {pins}</button>
      </div>
      <label className="library-search"><LibraryIcon name="search" />
        <input type="search" aria-label={uiText(locale, "searchMaps")} placeholder={uiText(locale, "searchMaps")}
          value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      {error && <p className="lib-error" role="alert">{uiText(locale, "couldNotSaveThisMarker")}</p>}
      <div className="library-scroll">
        {visible.map(m => {
          const pin = m.pinned ? (uiText(locale, "unpin")) : (uiText(locale, "pinToLadder"));
          const veto = m.struck ? (uiText(locale, "restoreMap")) : (uiText(locale, "vetoMap"));
          return <div className="map-row" key={m.id} data-selected={map.id === m.id} data-struck={m.struck} data-pinned={m.pinned}>
            <button type="button" className="map-pick" aria-pressed={map.id === m.id} onClick={() => onSelect(m.id)}>
              <strong>{name(m)}</strong>
              <small>{uiText(locale, "games")} · {m.matches.length} {m.notes.length > 0 && " · " + (uiText(locale, "noteCount")) + " " + m.notes.length}</small>
            </button>
            {m.id && <>
              <button type="button" className="map-pin" title={pin} aria-label={pin + " · " + m.title}
                disabled={pending} aria-pressed={m.pinned} onClick={() => void toggle(m, "pinned")}><LibraryIcon name="pin" /></button>
              <button type="button" className="map-veto" title={veto} aria-label={veto + " · " + m.title}
                disabled={pending} aria-pressed={m.struck} onClick={() => void toggle(m, "struck")}><LibraryIcon name="strike" /></button>
            </>}
          </div>;
        })}
      </div>
      <small className="library-tip">{uiText(locale, "pinCurrentLadderMapsVetoedMapsKeepTheir")}</small>
    </aside>
    {map ? <MapReport key={map.id} map={map} locale={locale} onMatch={onMatch} onNotes={onNotes} /> :
      <p className="library-panel library-empty">{ladder && !pins
        ? (uiText(locale, "pinAMapInAllToAddIt"))
        : (uiText(locale, "noMapsFound"))}</p>}
  </section>;
}
