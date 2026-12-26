import { MacroEvidence } from "./MacroEvidence.js";
import { uiText } from "../messages.js";
import { memo, useEffect, useState, type CSSProperties } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { AnalysisBridge, CoachPreviewData, ReplayData } from "../../shared/ipc/analysis.js";
import { clock, teamColor, unitLabel } from "./replay.js";
import { SkillEvidence } from "./CoachInsights.js";
import { CoachOpening } from "./CoachOpening.js";
import { CoachTime } from "./CoachResponse.js";

type EvidenceGame = Pick<ReplayData, "id" | "players" | "game_seconds" | "elapsed_gameloops" | "economy" | "battles" | "events" | "story">;
type View = {
  game: EvidenceGame; pid: number; locale: AppLanguage; onTime: (seconds: number) => void;
};
type Props = View & {
  api: AnalysisBridge; active: boolean; answer: AppLanguage; model: string; refined: boolean;
};

export const CoachPreview = memo(function CoachPreview({ api, active, answer, model, refined, ...view }: Props) {
  const { locale, game, pid } = view;
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ refined: boolean; data?: CoachPreviewData }>();
  const current = result?.refined === refined ? result : undefined;
  useEffect(() => {
    // Match and player form the component key. Language and model affect
    // instructions only. Recalculate the evidence when positions change.
    if (!active || !open || current) return;
    let live = true;
    void api.previewCoach(game.id, pid, answer, model).then(data => {
      if (live) setResult({ refined, data });
    }, () => { if (live) setResult({ refined }); });
    return () => { live = false; };
  }, [open, active, current, api, game.id, pid, answer, model, refined]);

  return <details className="coach-preview" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{uiText(locale, "previewMatchData")}</summary>
    {open && <div className="coach-preview-body">
      <small>{uiText(locale, "thisPreviewRunsLocallyAndUsesNoApi")}</small>
      {!current ? <span role="status">{uiText(locale, "comparingPlayers")}</span> :
        current.data ? <MatchEvidence {...view} data={current.data} /> :
        <button type="button" className="review-button" onClick={() => setResult(undefined)}>
          {uiText(locale, "couldNotLoadPreviewRetry")}
        </button>}
    </div>}
  </details>;
});

// Align rounded coach labels with the actual game loop. Seeking to the
// integer second could display the previous economy sample or a dead unit.
export function checkpointSeconds(game: EvidenceGame, stamp: string) {
  if (stamp === clock(game.game_seconds)) return game.game_seconds;
  const hz = game.elapsed_gameloops / game.game_seconds;
  const row = game.economy.find(e => clock(e.tick / hz) === stamp);
  return row && row.tick / hz;
}

// A start at 0:49.375 is labelled 0:49. Jump to the actual construction
// event so the player can already see the new building on the paused map.
export function constructionSeconds(game: EvidenceGame, stamp: string,
  site?: { pid: number; type: string; kind: "spawn" | "death" | "ready" }) {
  const hz = game.elapsed_gameloops / game.game_seconds;
  const event = game.story.events.find(e => e.category === "building" && !e.hallucination &&
    ((e.kind === "spawn" || e.kind === "death") && !e.ready || e.kind === "ready") &&
    (!site || (site.pid === e.owner_pid && site.kind === e.kind && site.type.toUpperCase() === e.unit.toUpperCase())) &&
    clock(e.tick / hz) === stamp);
  return event && event.tick / hz;
}

// Emitted unit times are rounded just like building starts. Keep the
// player, form and readiness checks when selecting the exact tracker loop.
export function arrivalSeconds(game: EvidenceGame, pid: number, stamp: string, type?: string) {
  const hz = game.elapsed_gameloops / game.game_seconds;
  const event = game.story.events.find(e => e.owner_pid === pid && e.ready && !e.hallucination &&
    e.category === "army" && (e.kind === "spawn" || e.kind === "ready" || e.kind === "type") &&
    (!type || e.unit.toUpperCase() === type.toUpperCase()) && clock(e.tick / hz) === stamp);
  return event && event.tick / hz;
}

export function beforeLossSeconds(game: EvidenceGame, battle: number) {
  const b = game.battles[battle - 1];
  if (!b || b.id !== battle) return;
  const first = b.losses.reduce((tick, i) => Math.min(tick, game.events[i]?.tick ?? Infinity), Infinity);
  if (Number.isFinite(first)) return Math.max(0, first - 1) / (game.elapsed_gameloops / game.game_seconds);
}

export function MatchEvidence({ game, pid, locale, onTime, data }: View & { data: CoachPreviewData }) {
  const { comparison, position_summary: positions } = data;
  const { you, at, sustained_deficit: deficit } = comparison;
  const marked = (stamp: string) => stamp === deficit?.from || stamp === deficit?.widest_supply_gap_at;
  const sum = (mg?: [number | null, number | null]) =>
    mg?.[0] != null && mg[1] != null ? mg[0] + mg[1] : undefined;
  const player = game.players.find(p => p.pid === pid);
  const rival = game.players.find(p => p.team !== player?.team);
  const other = game.players.length === 2 ? comparison.opponents?.[0] : undefined;
  const peak = deficit ? at.indexOf(deficit.widest_supply_gap_at) : -1;
  const delta = (label: string, left?: number | null, right?: number | null) => {
    if (left == null || right == null) return null;
    const value = left - right;
    return <span>{label} <b data-sign={Math.sign(value)}>
      {value < 0 ? "−" : value > 0 ? "+" : ""}{Math.abs(value)}
    </b></span>;
  };
  const time = (stamp: string, exact?: number) => <CoachTime stamp={stamp} seconds={game.game_seconds}
    locale={locale} onTime={fallback => onTime(exact ?? fallback)} />;
  const seek = (stamp: string) => time(stamp, checkpointSeconds(game, stamp));
  const colors = player && rival
    ? { "--own":teamColor(player.team), "--other":teamColor(rival.team) } as CSSProperties : undefined;
  const pair = (a?: number | null, b?: number | null) => <>
    <b>{a ?? "—"}</b> / <b>{b ?? "—"}</b>
  </>;
  const pressure = (value: typeof you.supply_pressure) => value
    ? value.at_or_above_cap + "/" + value.samples_below_200_cap : "—";

  return <section className="match-evidence" style={colors}>
    <SkillEvidence data={data} locale={locale} time={seek} />
    {player && rival && other && <div className="evidence-sides">
      <b style={{color:teamColor(player.team)}}>{uiText(locale, "you")}</b>
      {" / "}<b style={{color:teamColor(rival.team)}}>{uiText(locale, "opponent")}</b>
    </div>}
    {player && rival && <CoachOpening data={data} locale={locale} seek={seek} pair={pair}
      unitTime={(stamp, type, own) => <CoachTime stamp={stamp} locale={locale} seconds={game.game_seconds}
        onTime={fallback => onTime(arrivalSeconds(game, own ? pid : rival.pid, stamp, type) ?? fallback)} />}
      fightTime={(stamp, id, key) => {
        const battle = game.battles[id - 1];
        return time(stamp, battle?.id === id ? battle[key] * game.game_seconds / game.elapsed_gameloops : undefined);
      }}
      siteTime={(stamp, type, own, kind) => <CoachTime stamp={stamp} locale={locale} seconds={game.game_seconds}
        onTime={fallback => onTime(constructionSeconds(game, stamp, {pid: own ? pid : rival.pid, type, kind}) ?? fallback)} />} />}
    {player && rival && other && <>
      {deficit && <div className="evidence-alert">
        <strong>{uiText(locale, "sustainedDeficit")}</strong>
        <div>{seek(deficit.from)} – {seek(deficit.through)} · {uiText(locale, "samples")}{deficit.samples}</div>
        <small>{uiText(locale, "widestSupplyGapInThisStretchAt")}{seek(deficit.widest_supply_gap_at)}</small>
        {peak >= 0 && <div className="evidence-gaps" aria-label={uiText(locale, "yourLeadOrDeficit")}>
          {delta(uiText(locale, "supplyLabel"), you.supply_used_cap?.[peak]?.[0], other.supply_used_cap?.[peak]?.[0])}
          {delta(uiText(locale, "workers"), you.workers_active[peak], other.workers_active[peak])}
          {delta(uiText(locale, "bases"), you.halls_grounded?.[peak], other.halls_grounded?.[peak])}
          {delta(uiText(locale, "forceValue"), sum(you.active_forces_mg?.[peak]), sum(other.active_forces_mg?.[peak]))}
          {delta(uiText(locale, "incomeMin"), sum(you.income_mg_per_min?.[peak]), sum(other.income_mg_per_min?.[peak]))}
        </div>}
      </div>}
      <table className="evidence-table">
        <thead><tr>
          <th>{uiText(locale, "time")}</th><th>{uiText(locale, "workers")}</th>
          <th>{uiText(locale, "army")}</th><th>{uiText(locale, "bases")}</th>
        </tr></thead>
        <tbody>{at.map((stamp, i) => <tr key={i} data-deficit={marked(stamp)}>
          <td>{seek(stamp)}</td><td>{pair(you.workers_active[i], other.workers_active[i])}</td>
          <td>{pair(you.army_ready?.[i], other.army_ready?.[i])}</td>
          <td>{pair(you.halls_grounded?.[i], other.halls_grounded?.[i])}</td>
        </tr>)}</tbody>
      </table>
      <small>{uiText(locale, "activeWorkersCombatAndSupportUnitsAndGrounded")}</small>
      {you.supply_used_cap && other.supply_used_cap && <details className="evidence-values" open={!!deficit}>
        <summary>{uiText(locale, "supplyIncomeAndForceValue")}</summary>
        <table className="evidence-table">
          <thead><tr>
            <th>{uiText(locale, "time")}</th><th>{uiText(locale, "supplyLabel")}</th>
            <th>{uiText(locale, "perMin")}</th><th>{uiText(locale, "forces")}</th>
          </tr></thead>
          <tbody>{at.map((stamp, i) => <tr key={i} data-deficit={marked(stamp)}>
            <td>{seek(stamp)}</td>
            <td>{pair(you.supply_used_cap?.[i]?.[0], other.supply_used_cap?.[i]?.[0])}</td>
            <td>{pair(sum(you.income_mg_per_min?.[i]), sum(other.income_mg_per_min?.[i]))}</td>
            <td>{pair(sum(you.active_forces_mg?.[i]), sum(other.active_forces_mg?.[i]))}</td>
          </tr>)}</tbody>
        </table>
        <small>{uiText(locale, "usedSupplyIncludesWorkersIncomePerMinuteAnd")}</small>
      </details>}
      <MacroEvidence data={data} locale={locale} seek={seek} time={time} />
      <div className="evidence-supply">
        <strong>{uiText(locale, "cappedSamples")}</strong>
        <span style={{color:teamColor(player.team)}}>{pressure(you.supply_pressure)}</span>
        <span style={{color:teamColor(rival.team)}}>{pressure(other.supply_pressure)}</span>
      </div>
      <small>{uiText(locale, "samplesAtOrOverSupplyOutOfAll")}</small>
    </>}
    {positions && <>
      <h4>{uiText(locale, "scoutingThrough")}{time(positions.through)}</h4>
      <small>{uiText(locale, "whenABaseByMineralsCouldHaveCome")}</small>
      {(["your_team", "opposing_team"] as const).map((side, idx) => {
        const report = positions.scouting[side];
        const tech = Object.entries(report.tech_possible_first_sight)
          .sort(([,a], [,b]) => a.length - b.length || a.localeCompare(b));
        return <details key={side} className="evidence-scout">
          <summary>{idx === 0 ? (uiText(locale, "yourTeamSScouting")) : (uiText(locale, "opponentSScouting"))}</summary>
          {report.enemy_halls.length > 0 && <table>
            <thead><tr><th>{uiText(locale, "baseSince")}</th><th>{uiText(locale, "inRangeLabel")}</th><th>{uiText(locale, "source")}</th></tr></thead>
            <tbody>{report.enemy_halls.map((hall, i) => <tr key={i}>
              <td>{time(hall.at_site_from)}</td>
              <td>{hall.possible_first_sight ? time(hall.possible_first_sight) : "—"}</td>
              <td>{hall.source ? unitLabel(hall.source, locale) : "—"}{hall.source_hallucination && (uiText(locale, "hallucination"))}</td>
            </tr>)}</tbody>
          </table>}
          <small>{uiText(locale, "periodsOfBaseCoverageBy13Units")} · {report.small_group_windows}</small>
          {tech.length > 0 && <div className="evidence-tech">
            <strong>{uiText(locale, "possibleFirstTechSightings")}</strong>
            {tech.map(([kind, stamp]) => {
              const site = report.tech_under_construction_at_sight?.[kind];
              return <div key={kind}>{time(stamp)} {unitLabel(kind, locale)}
                {site && <small> · {uiText(locale, "inProgress")}{site.start && <> ({time(site.start)})</>}
                  {site.ended_unfinished ? <> · {uiText(locale, "unfinished")} {time(site.ended_unfinished)}</>
                    : site.ready && <> · {uiText(locale, "ready")} {time(site.ready)}</>}
                </small>}
              </div>;
            })}
          </div>}
        </details>;
      })}
    </>}
    <small>{uiText(locale, "fightsWithLossesInTheSummary")} · {data.selected_engagements.length}
      {positions && (uiText(locale, "withMovement")) + positions.fights.length}</small>
    {positions && positions.fights.length > 0 && <details className="evidence-fights">
      <summary>{uiText(locale, "movementNearFights")}</summary>
      <small>{uiText(locale, "yourTeamOpponentsCombatAndSupportUnitsWithin")}</small>
      <table className="evidence-table">
        <thead><tr>
          <th>{uiText(locale, "fight")}</th><th>{uiText(locale, "nearby")}</th>
          <th>{uiText(locale, "closer")}</th><th>{uiText(locale, "away")}</th>
        </tr></thead>
        <tbody>{positions.fights.map(({ battle, at: times, your_team: a, opposing_team: b }) => <tr key={battle}>
          <td>#{battle} {time(times[1], beforeLossSeconds(game, battle))}</td>
          <td>{pair(a.nearby_counts[1], b.nearby_counts[1])}</td>
          <td>{pair(a.approached, b.approached)}</td>
          <td>{pair(a.moved_away, b.moved_away)}</td>
        </tr>)}</tbody>
      </table>
    </details>}
    <details className="evidence-raw">
      <summary>{uiText(locale, "allMatchDataForAiJson")}</summary>
      <pre tabIndex={0}>{JSON.stringify(data, null, 2)}</pre>
    </details>
  </section>;
}
