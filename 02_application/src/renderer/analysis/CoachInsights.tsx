import { raceLabel } from "../i18n.js";
import { estimateDifference } from "./coach-feedback.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { Fragment, useState, type CSSProperties, type ReactNode } from "react";
import type { CoachExecution, CoachLevels, CoachOptimization, CoachPreviewData, PracticeBuild, ReplayData, ReplayPlayer } from "../../shared/ipc/analysis.js";
import { clock, shownName, teamColor } from "./replay.js";
import "./coach-insights.css";

type Timed = { locale: AppLanguage; time: (stamp: string) => ReactNode };
type Reason = Extract<CoachLevels, { unavailable: string }>["unavailable"];

function unavailable(reason: Reason, locale: AppLanguage) {
  return {
    short: uiText(locale, "thisGameLastedUnderThreeMinutesTooLittle"),
    computer: uiText(locale, "thisMatchIncludesAComputerPlayerNoMmr"),
    race: uiText(locale, "mmrEstimatesRequireAKnownStandardSc2Race"),
    metadata: uiText(locale, "participantDetailsAreMissingTryReopeningTheFile"),
    region: uiText(locale, "noReliableLeagueThresholdsForThisRegion"),
    format: uiText(locale, "estimatesCoverStandardMapsWithEqualTeams1v1"),
  }[reason];
}

function roleLabel(role: string, duel: boolean, locale: AppLanguage) {
  if (role === "you") return uiText(locale, "you");
  const [type, index] = role.split("_");
  const side = type === "ally" ? (uiText(locale, "ally")) : (uiText(locale, "opponent"));
  return side + (duel ? "" : " " + index);
}

const instructions = {
  buildings: ["Build", "Здание", "Bauen"],
  units: ["Train", "Юнит", "Ausbilden"],
  upgrades: ["Research", "Грейд", "Forschen"],
  actions: ["Action", "Действие", "Aktion"],
} as const;

function PracticeTable({ variant, index, locale }: { variant: PracticeBuild; index: number; locale: AppLanguage }) {
  const kinds = Object.keys(instructions) as (keyof typeof instructions)[];
  const steps = kinds.flatMap(kind => variant[kind].map(row => ({ ...row, kind })))
    .sort((a, b) => a.seconds - b.seconds);
  return <details className="practice-build">
    <summary>
      <b>{index + 1}</b>
      <span>{variant.title}</span>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6L8 11L13 6" /></svg>
    </summary>
    <p className="practice-trigger">{variant.when}</p>
    <table aria-label={variant.title}>
      <thead><tr>
        <th scope="col">{uiText(locale, "time")}</th>
        <th scope="col">{uiText(locale, "whatToDo")}</th>
      </tr></thead>
      <tbody>{steps.map(({ seconds, instruction, kind }, n) =>
        <tr key={n} data-kind={kind}>
          <th scope="row"><time dateTime={"PT" + seconds + "S"}>{clock(seconds)}</time></th>
          <td><small>{instructions[kind][localeIndex(locale)]}</small>{instruction}</td>
        </tr>)}</tbody>
    </table>
  </details>;
}

export function BuildPlan({ build, locale, time }: Timed & { build: CoachOptimization }) {
  return <>
    <h4>{uiText(locale, "buildOrderOptimization")}</h4>
    <p className="build-intent"><strong>{uiText(locale, "likelyPlan")}</strong> {build.plan}</p>
    <ol className="build-sequence">{build.steps.map((step, i) => <li key={i}>
      <div>{time(step.at)}</div>
      <div><strong>{step.change}</strong><p>{step.why}</p></div>
    </li>)}</ol>
    {!!build.variants?.length && <section className="practice-plans">
      <h5>{uiText(locale, "practiceBuilds")}</h5>
      <small>{uiText(locale, "suggestedTimesFromTheStartOfYourNext")}</small>
      {build.variants.map((variant, index) =>
        <PracticeTable key={index} variant={variant} index={index} locale={locale} />)}
    </section>}
    <div className="build-check">
      <strong>{uiText(locale, "checkpointForTheNextGame")}</strong>
      <p>{build.checkpoint}</p>
    </div>
  </>;
}

const leagues = {
  bronze: ["Bronze", "Бронза", "Bronze"], silver: ["Silver", "Серебро", "Silber"], gold: ["Gold", "Золото", "Gold"],
  platinum: ["Platinum", "Платина", "Platin"], diamond: ["Diamond", "Алмаз", "Diamant"], master: ["Master+", "Мастер+", "Meister+"],
};

type LevelProps = {
  locale: AppLanguage; levels: CoachLevels; players: ReplayPlayer[];
  timings: (text: string) => ReactNode;
};

function ExecutionDetails({ data, locale, time }: Timed & { data: CoachExecution }) {
  const ref = data.s68_comparison;
  const index = localeIndex(locale);
  const groups = [uiText(locale, "playedGame"), leagues.gold[index], leagues.diamond[index], uiText(locale, "referenceMaster")];
  return <details className="coach-execution">
    <summary>{uiText(locale, "executionByPhase")}</summary>
    <div className="execution-table">
      <table aria-label={uiText(locale, "executionByPhase")}>
        <thead><tr>
          <th scope="col">{uiText(locale, "time")}</th>
          <th scope="col">{uiText(locale, "workers")}</th>
          <th scope="col">{uiText(locale, "lost")}</th>
          <th scope="col">{uiText(locale, "mineralReserve")}</th>
          <th scope="col">{uiText(locale, "supplyCap")}</th>
        </tr></thead>
        <tbody>{data.phases.map(p => <tr key={p.through}>
          <th scope="row">{time(p.from)}<wbr />–{time(p.through)}</th>
          <td>{p.workers_active ?? "—"}</td><td>{p.workers_lost}</td>
          <td>{p.median_mineral_bank_s != null ? p.median_mineral_bank_s + " " + uiText(locale, "secondsShort") : "—"}</td>
          <td>{p.at_cap[1] ? p.at_cap.join("/") : "—"}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <small>{uiText(locale, "phaseWorkerHint")}</small>
    <small>{uiText(locale, "phaseBankHint")}</small>
    {ref && <>
      <div className="execution-table">
        <table>
          <caption>{uiText(locale, "raceBenchmarks")}</caption>
          <thead><tr>
            <th scope="col">{uiText(locale, "playerLevel")}</th>
            <th scope="col">{uiText(locale, "workers")} {time("6:00")}</th>
            {ref.income_mg_near_8m && <th scope="col">{uiText(locale, "incomePerMinShort")} {ref.income_at && time(ref.income_at)}</th>}
          </tr></thead>
          <tbody>{groups.map((label, i) => <tr key={i} className={i === 0 ? "execution-observed" : undefined}>
            <th scope="row">{label}</th><td>{ref.live_workers_6m[i]}</td>
            {ref.income_mg_near_8m && <td>{ref.income_mg_near_8m[i]}</td>}
          </tr>)}</tbody>
        </table>
      </div>
      <small>{uiText(locale, "ladderReferenceHint")}</small>
    </>}
  </details>;
}

export function estimateGap(recorded: number, band: {low: number; high: number}, estimate?: number) {
  return signedGap(estimateDifference(recorded, band, estimate));
}

function signedGap(delta?: number) {
  if (delta == null) return undefined;
  return delta > 0 ? "+" + delta : delta < 0 ? "−" + Math.abs(delta) : "0";
}

// This table is available offline and deliberately independent of any selected
// provider or paid review. Keep player order consistent with the map header.
export function OpeningMechanics({ game, locale }: {
  game: Pick<ReplayData, "players" | "game_seconds" | "blizzard_map" | "unscaled">;
  locale: AppLanguage;
}) {
  const [reveal, setReveal] = useState(false);
  const { players } = game;
  if (players.length !== 2 || players[0].team === players[1].team || game.unscaled ||
      !game.blizzard_map || players.some(p => p.human !== true)) return null;
  const present = players.some(p => p.opening_mechanics);
  const canCompare = players.some(p => p.opening_mechanics && p.replay_mmr != null);
  const row = (label: string, value: (p: ReplayPlayer) => ReactNode, accent = false) =>
    <tr className={accent ? "execution-observed" : undefined}>
      <th scope="row">{label}</th>
      {players.map(p => <td key={p.pid}>{value(p) ?? "—"}</td>)}
    </tr>;
  return <details className="opening-mmr">
    <summary>{uiText(locale, "openingMmr")} <span>0:00–4:00</span></summary>
    <div className="coach-preview-body">
      {!present ? <small>{uiText(locale, game.game_seconds < 240 ? "openingMmrShort" : "openingMmrMissing")}</small> : <>
        <div className="execution-table">
          <table aria-label={uiText(locale, "openingMmr")}>
            <thead><tr>
              <th scope="col">{uiText(locale, "openingMmrMetric")}</th>
              {players.map(p => <th key={p.pid} scope="col" title={shownName(p.name)} style={{ color: teamColor(p.team) }}>
                {shownName(p.name)}
              </th>)}
            </tr></thead>
            <tbody>
              {row("MMR", p => p.opening_mechanics && "≈ " + p.opening_mechanics.estimate, true)}
              {reveal && row(uiText(locale, "replayMmr"), p => p.replay_mmr)}
              {reveal && row(uiText(locale, "estimateMinusReplay"), p => {
                const mid = p.opening_mechanics?.estimate;
                if (mid != null && p.replay_mmr != null) return signedGap(mid - p.replay_mmr);
              })}
              {row(uiText(locale, "openingMmrCommands"), p => p.opening_mechanics?.spaced_commands)}
              {row(uiText(locale, "openingMmrGroups"), p => p.opening_mechanics?.groups)}
              {row(uiText(locale, "openingMmrCamera"), p => p.opening_mechanics?.camera_commands)}
              {row(uiText(locale, "openingMmrActivity"), p => p.opening_mechanics && p.opening_mechanics.active_windows + "/24")}
            </tbody>
          </table>
        </div>
        {canCompare && <button className="review-button compare-rating" type="button" aria-pressed={reveal}
          onClick={() => setReveal(value => !value)}>
          {uiText(locale, reveal ? "hideReplayMmr" : "compareWithReplayMmr")}
        </button>}
        <small>{uiText(locale, "openingMmrHint")}</small>
        {players.some(p => !p.opening_mechanics) && <small>{uiText(locale, "openingMmrMissing")}</small>}
      </>}
    </div>
  </details>;
}

export function PlayerLevels({ locale, levels, players, timings }: LevelProps) {
  const [reveal, setReveal] = useState(false);
  const title = <h4>{uiText(locale, "playerLevel")}</h4>;
  if ("unavailable" in levels) return <>{title}<small>{unavailable(levels.unavailable, locale)}</small></>;
  const compared = levels.players.map(result => ({
    ...result, player: players.find(p => p.pid === result.pid),
  })).sort((a, b) => Number(b.role === "you") - Number(a.role === "you"));
  const local = levels.method === "mechanics-4m";
  const canReveal = compared.some(({ player, band }) => player?.replay_mmr != null && (!local || band));
  return <>
    {title}
    <small>{levels.region} · {levels.format}{levels.region !== "CN" && <> · {uiText(locale, "season")}{levels.season}</>}
      {!levels.method && <> · {uiText(locale, "openingMmrLegacy")}</>}</small>
    <small>{uiText(locale, local ? "openingMmrReview" : "performanceInThisMatchTheLeagueReflectsThe")}</small>
    {compared.map(({ role, player, band, evidence, uncertainty, execution, estimate }) => {
      const label = roleLabel(role, levels.format === "1v1", locale);
      const recorded = player?.replay_mmr;
      const gap = reveal && band && recorded != null ? estimateGap(recorded, band, estimate) : undefined;
      return <section className="level-side" key={role} style={{ "--side": teamColor(player?.team ?? 0) } as CSSProperties}>
        <header><strong>{player ? shownName(player.name) : label}</strong>
          {player?.apm != null && <span>{player.apm} APM</span>}
        </header>
        {player && <small>{label}{player.race && " · " + raceLabel(player.race, locale)}</small>}
        {band ? <>
          <div className="level-band">
            <b>{local ? "≈ " + estimate : band.low + "–" + band.high} MMR</b>
            {band.league && <strong>{leagues[band.league][localeIndex(locale)]}</strong>}
          </div>
          {local && !band.league && <small>{uiText(locale, "noReliableLeagueThresholdsForThisRegion")}</small>}
          <small>{local && <>{band.low}–{band.high} · </>}{band.confidence === "moderate"
            ? (uiText(locale, "moderateConfidence"))
            : (uiText(locale, "lowConfidence"))}</small>
        </> : <strong>{uiText(locale, "insufficientEvidenceForMmr")}</strong>}
        <p>{timings(evidence)}</p>
        <small className="level-caveat">{timings(uncertainty)}</small>
        {execution && <ExecutionDetails data={execution} locale={locale} time={timings} />}
        {reveal && <div className="level-file">
          {uiText(locale, "replayMmr")} <strong>{recorded ?? "—"}</strong>
          {band && recorded != null && <span>{recorded < band.low ? (uiText(locale, "belowRange"))
            : recorded > band.high ? (uiText(locale, "aboveRange"))
            : (uiText(locale, "inRange"))}</span>}
          {gap != null && <span className="level-gap">{uiText(locale, "estimateMinusReplay")} <b>{gap}</b></span>}
        </div>}
      </section>;
    })}
    {canReveal && <button className="review-button compare-rating" type="button" aria-pressed={reveal}
      onClick={() => setReveal(value => !value)}>
      {reveal ? (uiText(locale, "hideReplayMmr"))
        : (uiText(locale, "compareWithReplayMmr"))}
    </button>}
    <small>{uiText(locale, "theCoachNeverReceivesReplayMmrItMay")}</small>
  </>;
}

export function SkillEvidence({ data, locale, time }: Timed & { data: CoachPreviewData }) {
  const form = data.performance;
  if (!form) return null;
  if ("unavailable" in form) return <small>{unavailable(form.unavailable, locale)}</small>;
  const sides = Object.entries(form.players).sort(([a],[b]) => Number(b === "you") - Number(a === "you"));
  return <details className="evidence-level">
    <summary>{uiText(locale, "playerLevelEvidence")}</summary>
    {sides.map(([role, p]) => {
      const trade = p.resource_trade, map = p.map_presence;
      return <div key={role}>
        <strong>{roleLabel(role, form.format === "1v1", locale)} · {raceLabel(p.race, locale)}</strong>
        <dl>
          <dt>APM</dt><dd>{p.apm ?? "—"}</dd>
          <dt>{uiText(locale, "peakWorkers")}</dt><dd>{p.peak_workers ?? "—"}</dd>
          <dt>{uiText(locale, "peakIncomePerMinute")}</dt><dd>{p.peak_income_mg_per_min ?? "—"}</dd>
          <dt>{uiText(locale, "workersKilledLost")}</dt><dd>{p.workers_killed} / {p.workers_lost}</dd>
          {p.at_cap_samples[1] > 0 && <>
            <dt>{uiText(locale, "samplesAtSupplyCap")}</dt>
            <dd>{p.at_cap_samples[0]} / {p.at_cap_samples[1]}</dd>
          </>}
          {trade && <>
            <dt>{uiText(locale, "destroyedLostBy")}{time(trade.through)}</dt>
            <dd>{trade.destroyed} / {trade.lost}</dd>
          </>}
          {map && <>
            <dt>{uiText(locale, "onOpponentSHalf")}</dt>
            <dd>{Math.round(100 * map.forward_samples / map.observed_samples)}%</dd>
            <dt>{uiText(locale, "with3UnitsForward")}</dt>
            <dd>{Math.round(100 * map.three_plus_forward_samples / map.observed_samples)}%</dd>
            {map.first_forward && <><dt>{uiText(locale, "firstObserved")}</dt><dd>{time(map.first_forward)}</dd></>}
          </>}
        </dl>
        {p.execution && <ExecutionDetails data={p.execution} locale={locale} time={time} />}
        {p.estimate_allowed === false && <small>{uiText(locale, "insufficientEvidenceForMmr")}</small>}
      </div>;
    })}
    {!!form.trade_windows?.length && <div className="level-trades">
      <strong>{uiText(locale, "lossesAroundFights")}</strong>
      <small>{uiText(locale, "youOpponentMineralsAndGas")}</small>
      <dl>{form.trade_windows.map(w => <Fragment key={w.battle}>
        <dt>#{w.battle} · {time(w.from)} – {time(w.to)}</dt>
        <dd>{w.your_loss} / {w.opponent_loss}</dd>
      </Fragment>)}</dl>
      <small>{uiText(locale, "wholeMapLossesBetweenTwoSamplesOverlappingEngagements")}</small>
    </div>}
    <small>{uiText(locale, "incomeAndTradesCombineMineralsAndGasApm")}</small>
    <small>{uiText(locale, "countsSamplesWithACapBelow200Reaching")}</small>
    <small>{uiText(locale, "replayMmrStaysOnThisComputerWhenAvailable")}</small>
    {sides.some(([, p]) => p.map_presence) && <small>{uiText(locale, "from200ShareOfArmySamplesWith")}</small>}
  </details>;
}
