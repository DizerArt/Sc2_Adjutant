import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import type { ReactNode } from "react";
import type { CoachPreviewData } from "../../shared/ipc/analysis.js";
import { unitLabel } from "./replay.js";

type Props = {
  data: CoachPreviewData; locale: AppLanguage;
  siteTime: (stamp: string, type: string, own: boolean, kind: "spawn" | "ready" | "death") => ReactNode;
  unitTime: (stamp: string, type: string, own: boolean) => ReactNode;
  fightTime: (stamp: string, id: number, key: "start" | "end") => ReactNode;
  seek: (stamp: string) => ReactNode;
  pair: (a?: number | null, b?: number | null) => ReactNode;
};

export function CoachOpening({ data, locale, siteTime, unitTime, fightTime, seek, pair }: Props) {
  const trade = data.comparison.opening_exchange;
  const fight = trade && data.selected_engagements.find(e => e.battle === trade.battle);
  // Both construction lists use zones relative to the builder. The time
  // labels come from the backend and have the same M:SS format as the map.
  const sites = [data.your_timing, data.opponent_timing].flatMap((side, i) =>
    side ? [...side.completed_construction, ...(side.ended_unfinished ?? [])]
      .filter(s => /^\d:[0-5]\d$/.test(s.start) && s.start <= "5:00")
      .map(site => ({ site, own: i === 0 })) : []
  ).sort((a,b) => a.site.start.localeCompare(b.site.start));
  const arrivals = [data.your_timing?.early_field_arrivals, data.opponent_timing?.early_field_arrivals];
  if (!sites.length && !fight?.from && !arrivals.some(list => list?.length)) return null;
  const zones = {
    own_main: uiText(locale, "ownMain"),
    own_expansion: uiText(locale, "ownExpansion"),
    enemy_main: uiText(locale, "enemyMain"),
    enemy_expansion: uiText(locale, "enemyExpansion"),
    forward: uiText(locale, "forward"),
  };
  const names = [uiText(locale, "you"), uiText(locale, "opponent")];
  return <details className="evidence-opening">
    <summary>{uiText(locale, "openingFirst5Minutes")}</summary>
    {trade && fight?.from && <>
      <h4>{fightTime(fight.from, fight.battle, "start")}{fight.to && fight.to !== fight.from && <> – {fightTime(fight.to, fight.battle, "end")}</>} · {uiText(locale, "fight")} #{fight.battle}</h4>
      <small>{uiText(locale, "mostLossesInAnOpeningFight")}
        {fight.first_loss_zone && <><br />{uiText(locale, "firstLoss")} · {zones[fight.first_loss_zone]}</>}</small>
      {fight.losses && (["you", "opponents"] as const).map((key, i) =>
        <div className="opening-losses" data-own={i === 0} key={key}>
          <b>{names[i]}</b> · {Object.entries(fight.losses?.[key] ?? {})
            .map(([unit, n]) => n + " × " + unitLabel(unit, locale)).join(", ") || (uiText(locale, "noLosses"))}
        </div>)}
      {(trade.before || trade.after) && <>
        <table className="evidence-table">
          <thead><tr>
            <th>{uiText(locale, "time")}</th><th>{uiText(locale, "workers")}</th>
            <th>{uiText(locale, "forces")}</th>
          </tr></thead>
          <tbody>{[trade.before, trade.after].map((row, i) => row && <tr key={i}>
            <td>{seek(row.at)}</td><td>{pair(...row.workers)}</td><td>{pair(...row.force_value)}</td>
          </tr>)}</tbody>
        </table>
        <small>{uiText(locale, "forceValueAcrossTheMapInMineralsPlus")}</small>
      </>}
    </>}
    {arrivals.map((list, side) => !!list?.length && <details className="build-arrivals" key={side}>
      <summary>{uiText(locale, side === 0 ? "yourFirstUnits" : "opponentFirstUnits")} · {list.length}</summary>
      <small>{uiText(locale, "firstObservedCombatAndSupportUnitsProductionQueue")}</small>
      <div>{list.map(([stamp, type], i) => <span key={i}>
        {unitTime(stamp, type, side === 0)} {unitLabel(type, locale)}
      </span>)}</div>
    </details>)}
    {sites.length > 0 && <>
      <h4>{uiText(locale, "buildsByStartTime")}</h4>
      <small>{uiText(locale, "selectedBuildingsLocationsAreApproximateAndRelativeTo")}</small>
      <ol>{sites.map(({ site, own }, i) => <li data-own={own} key={i}>
        <div>{siteTime(site.start, site.type, own, "spawn")} <b>{unitLabel(site.type, locale)}</b></div>
        <small>{names[own ? 0 : 1]}{site.zone && " · " + zones[site.zone]}</small>
        {site.before && <small className="build-before">
          {uiText(locale, "sample")}{seek(site.before[0])} · {uiText(locale, "supply")} {site.before[1] ?? "—"}/{site.before[2] ?? "—"}
          {" · "}{uiText(locale, "workersLabel")} {site.before[3] ?? "—"}
          {(site.before[4] != null || site.before[5] != null) && <><br />
            {uiText(locale, "minerals")} {site.before[4] ?? "—"} · {uiText(locale, "gas")} {site.before[5] ?? "—"}
          </>}
        </small>}
        <span>{"ended" in site
          ? <><em>{uiText(locale, "unfinished")}</em> {siteTime(site.ended, site.type, own, "death")}</>
          : <>{uiText(locale, "ready")} {siteTime(site.ready, site.type, own, "ready")}</>}</span>
      </li>)}</ol>
    </>}
  </details>;
}
