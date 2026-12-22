import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Battle } from "../../shared/ipc/analysis.js";
import type { Cost } from "./army.js";
import { priceNote, ResourceFigures, sumResources } from "./ResourceRow.js";
import { clock, teamColor, unitLabel, type Replay } from "./replay.js";
import { battleTitle } from "./Timeline.js";
import { UnitIcon } from "./UnitIcon.js";

function FightCost({ cost, locale }: { cost: Cost; locale: AppLanguage }) {
  return <span className="resource-row fight-cost" data-total={sumResources(cost)} data-unpriced={cost.unpriced}
    title={priceNote(locale, cost.unpriced)}>
    <ResourceFigures value={cost} locale={locale} estimate />
  </span>;
}

function LossTypes({ types, label, locale }: { types: Map<string, number>; label: string; locale: AppLanguage }) {
  if (!types.size) return null;
  return <span className="loss-types">
    <em>{label}</em>
    {[...types].sort((a, b) => b[1] - a[1]).map(([unit, n]) =>
      <span key={unit}><UnitIcon name={unit} />{unitLabel(unit, locale)} ×{n}</span>)}
  </span>;
}

type BattleProps = { replay: Replay; locale: AppLanguage; zones: Battle[]; selected?: Battle; onBattle: (b: Battle) => void; jump: number };

export const BattleList = memo(function BattleList({ replay, locale, zones, selected, onBattle, jump }: BattleProps) {
  const [major, setMajor] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const handled = useRef(0);
  const all = replay.data.battles;
  const large = useMemo(() => all.filter(b => b.losses.length >= 10), [all]);
  const units = uiText(locale, "units");
  const structures = uiText(locale, "structures");
  useEffect(() => {
    if (!jump) { handled.current = 0; return; }
    if (handled.current === jump) return;
    if (major && selected && selected.losses.length < 10) { setMajor(false); return; }
    handled.current = jump;
    list.current?.querySelector('.battle-item[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [jump, major, selected]);
  return <section className="battle-list" ref={list}>
    <div className="battle-filter">
      <button type="button" aria-pressed={!major} onClick={() => setMajor(false)}>{uiText(locale, "all")} · {all.length}</button>
      <button type="button" aria-pressed={major} onClick={() => setMajor(true)}>{uiText(locale, "limit10Losses")} · {large.length}</button>
    </div>
    {!all.length && <p>{uiText(locale, "noEngagementMarkersInThisReplay")}</p>}
    {major && !large.length && <p>{uiText(locale, "noBattlesWith10OrMoreLosses")}</p>}
    {(major ? large : all).map(b => {
      const expanded = selected === b;
      const report = replay.reports.get(b)!;
      return <button key={b.id} className="battle-item" type="button" onClick={() => onBattle(b)}
        data-contact={b.losses.length === 0} aria-pressed={expanded} data-active={zones.includes(b)}
        style={{ "--zone": replay.zones.color.get(b) } as CSSProperties}>
        <span className="battle-title"><time>{clock(b.start / replay.hz)}{b.end - b.start > replay.hz && " – " + clock(b.end / replay.hz)}</time>
          <span>{battleTitle(b, locale)}</span></span>
        {b.losses.length > 0 ? <>
          <span className="battle-totals">
            {([["units", units], ["structures", structures]] as const).map(([field, label]) =>
              <span key={field} data-loss-kind={field}>
                {label}
                {report.sides.map((side, team) => {
                  const n = side.count[field];
                  return <b key={team} style={{ color: teamColor(team) }} title={replay.labels[team]}
                    aria-label={replay.labels[team] + " " + n}>{n}</b>;
                })}
              </span>)}
          </span>
          <span className="battle-cost"><em>{uiText(locale, "fightTotal")}</em><FightCost cost={report.cost} locale={locale} /></span>
        </> : <small>{uiText(locale, "noRecordedLosses")}</small>}
        {expanded && b.losses.length === 0 && <span className="battle-breakdown">{uiText(locale, "opponentsWereSampledNearbyAtTheSameTime")}</span>}
        {expanded && report.sides.map((side, team) => side.units.size || side.structures.size ?
          <span key={team} className="battle-breakdown" data-team={team}>
            <span className="battle-side"><strong style={{ color: teamColor(team) }}>{replay.labels[team]}</strong>
              <FightCost cost={side.cost} locale={locale} /></span>
            <LossTypes types={side.units} label={units} locale={locale} />
            <LossTypes types={side.structures} label={structures} locale={locale} />
          </span> : null)}
      </button>;
    })}
    {all.length > 0 && <p className="tracker-note">{uiText(locale, "costsAreEstimatedFromUnitsAndStructuresLost")}</p>}
  </section>;
});
