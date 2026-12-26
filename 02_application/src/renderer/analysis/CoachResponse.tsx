import { CoachLesson } from "./CoachLesson.js";
import { uiText } from "../messages.js";
import { memo, useRef } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { BuildPlan, PlayerLevels } from "./CoachInsights.js";
import type { Battle, CoachRun, ReplayPlayer } from "../../shared/ipc/analysis.js";
import { clock } from "./replay.js";

type Props = {
  run: CoachRun; result: ReplayPlayer["result"]; skill?: string; answer: AppLanguage;
  terranPatch?: string | null;
  players?: ReplayPlayer[]; battles: Battle[]; hz: number; seconds: number; oldBattleNumbers?: boolean;
  onBattle: (battle: Battle) => void; onTime: (seconds: number) => void;
};

type TimeProps = Pick<Props, "onTime" | "seconds"> & { locale: AppLanguage; stamp: string };

export function CoachTime({ stamp, seconds, locale, onTime }: TimeProps) {
  const [m, s] = stamp.split(":").map(Number);
  const time = m * 60 + s;
  if (!Number.isFinite(time) || time < 0 || time > Math.round(seconds)) return <>{stamp}</>;
  const label = (uiText(locale, "jumpTo")) + stamp;
  return <button type="button" className="coach-time" title={label} aria-label={label}
    onClick={() => onTime(time)}>{stamp}</button>;
}

export const CoachResponse = memo(function CoachResponse({ run, result, skill, terranPatch, answer, players = [], battles, hz, seconds, oldBattleNumbers, onBattle, onTime }: Props) {
  // The coach language can differ from the surrounding application's language.
  const locale = answer;
  const buildRef = useRef<HTMLElement>(null);
  const levelsRef = useRef<HTMLElement>(null);
  function jump(node: HTMLElement | null) {
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "start" });
  }
  const { review } = run;
  if (!review) return null;
  const outlook = result === "loss" ? review.outlook : undefined;
  const labels = {
    critical: uiText(locale, "criticalPosition"),
    behind: uiText(locale, "playingFromBehind"),
    contested: uiText(locale, "evenGame"),
    ahead: uiText(locale, "playingFromAhead"),
    unclear: uiText(locale, "insufficientEvidence"),
  };

  // Keep the response plain text. Only standalone in-game M:SS times can
  // become controls, never markup or links supplied by the model.
  function timings(text: string) {
    return text.split(/(?<![\p{L}\d_:])(\d{1,3}:[0-5]\d)(?![\p{L}\d_:])/gu).map((part, i) => {
      if (i % 2 === 0) return part;
      return <CoachTime key={i} stamp={part} seconds={seconds} locale={locale} onTime={onTime} />;
    });
  }

  const time = (stamp: string) => <CoachTime stamp={stamp} locale={locale} seconds={seconds} onTime={onTime} />;
  // Explain the prerequisite independently of the model, including on saved
  // reviews. A mention in the enemy army or the battle recap is not a build.
  const cyclone = (s?: string | null) => !!s && /(?:cyclone|zyklon|циклон)/iu.test(s);
  const advised = review.advice.some(item => cyclone(item.tip)) || cyclone(review.drill)
    || cyclone(outlook?.hold) || cyclone(outlook?.risk);
  const planned = review.optimization?.steps.some(step => cyclone(step.change))
    || review.optimization?.variants?.some(v => v.units.some(order => cyclone(order.instruction)));
  const prerequisite = terranPatch === "5.0.17" && <aside className="coach-requirement">
    <strong>SC2 5.0.17</strong> {uiText(locale, "cyclonePrerequisite")}
  </aside>;
  const build = review.optimization && <section ref={buildRef} className="coach-plan" tabIndex={-1}>
    {!advised && planned && prerequisite}
    <BuildPlan build={review.optimization} locale={locale} time={time} />
  </section>;
  const levels = review.player_levels && <section ref={levelsRef} className="coach-levels" tabIndex={-1}>
    <PlayerLevels levels={review.player_levels} locale={locale} players={players} timings={timings} />
  </section>;

  return <article className="coach-response" lang={answer}>
    {run.skill && run.skill !== skill && <small className="coach-saved">
      {uiText(locale, "savedReview")} · Coach {run.skill}
      {!review.macro && outlook && !review.opening && (uiText(locale, "requestANewReviewToGetTheCoach"))}
      {review.opening && !review.optimization && (uiText(locale, "requestANewReviewForBuildOptimizationAnd"))}
      {review.optimization && !review.optimization.variants?.length && (uiText(locale, "requestANewReviewToGetPracticeBuilds"))}
    </small>}
    {run.positionSummary != null && <small className="coach-review-source">{run.positionSummary
      ? (uiText(locale, "includesSc2PositionSummaries"))
      : (uiText(locale, "basedOnReplayEvents"))}</small>}
    {oldBattleNumbers && <small className="coach-legacy">{uiText(locale, "thisReviewPredatesHallucinationTrackingRostersAndFight")}</small>}
    {review.macro && <CoachLesson review={review} macro={review.macro} locale={locale} battles={oldBattleNumbers ? [] : battles}
      onBattle={onBattle} time={time} timings={timings} />}
    {!review.macro && review.optimization && <nav className="insight-links" aria-label={uiText(locale, "jumpToReviewSection")}>
      <button type="button" onClick={() => jump(buildRef.current)}>{uiText(locale, "buildOrder")}</button>
      {review.player_levels && <button type="button" onClick={() => jump(levelsRef.current)}>{uiText(locale, "playerLevel")}</button>}
    </nav>}
    {review.opening && <section className="coach-summary">
      <h4>{uiText(locale, "summary")}</h4>
      <p>{timings(review.summary)}</p>
      <h5>{uiText(locale, "openingOutcome")}</h5>
      <p>{timings(review.opening.impact)}</p>
      <h5>{uiText(locale, "earlyDecision")}</h5>
      <p>{timings(review.opening.adjustment)}</p>
    </section>}
    {advised && prerequisite}
    {outlook ? <>
      <div className="coach-outlook" data-state={outlook.state}>
        <h4><CoachTime stamp={outlook.at} locale={locale} seconds={seconds} onTime={onTime} /> {labels[outlook.state]}</h4>
        <p>{timings(outlook.verdict ?? review.summary)}</p>
      </div>
      {(outlook.hold || outlook.risk) && <section className="coach-options">
        {outlook.hold && <div>
          <h4>{uiText(locale, "howToHold")}</h4>
          <p>{timings(outlook.hold)}</p>
        </div>}
        {outlook.risk && <div className="coach-risk">
          <h4>{outlook.state === "critical" || outlook.state === "behind"
            ? (uiText(locale, "aComebackGamble"))
            : (uiText(locale, "whenToTakeARisk"))}</h4>
          <p>{timings(outlook.risk)}</p>
        </div>}
      </section>}
    </> : !review.opening && !review.macro && <>
      <h4>{uiText(locale, "matchSummary")}</h4>
      <p>{timings(review.summary)}</p>
    </>}
    {review.macro ? <>
      {build && <details className="lesson-reference">
        <summary>{uiText(locale, "buildOrderOptimization")}</summary>{build}
      </details>}
      {levels && <details className="lesson-reference">
        <summary>{uiText(locale, "playerLevel")}</summary>{levels}
      </details>}
    </> : <>{build}{levels}</>}
    {review.opponent_edge && <div className="coach-edge opponent">
      <h4>{outlook ? (uiText(locale, "opponentSDecision")) : (uiText(locale, "whereTheOpponentDidBetter"))}</h4>
      <p>{timings(review.opponent_edge)}</p>
    </div>}
    {review.your_edge && <div className="coach-edge player">
      <h4>{outlook ? (uiText(locale, "yourLeverage")) : (uiText(locale, "whereYouDidBetter"))}</h4>
      <p>{timings(review.your_edge)}</p>
    </div>}
    {review.decision && <div className="coach-decision">
      <h4>{uiText(locale, "respondingToTheirBuild")}</h4>
      <p>{timings(review.decision)}</p>
    </div>}
    {review.fundamentals && <section className="coach-fundamentals">
      <h4>{uiText(locale, "headToHeadReview")}</h4>
      {([
        ["workers", uiText(locale, "workersIncome")],
        ["production", uiText(locale, "armyProduction")],
        ["bases", uiText(locale, "expansions")],
        ["supply", uiText(locale, "supplyBlocks")],
        ["scouting", uiText(locale, "scouting")],
        ["composition", uiText(locale, "armyComposition")],
      ] as const).map(([field, label]) => <details key={field}>
        <summary>{label}</summary><p>{timings(review.fundamentals?.[field] ?? "")}</p>
      </details>)}
    </section>}
    {!review.macro && review.advice.map(({ battle, tip }, i) => <div key={i}>
      {battle > 0 && !oldBattleNumbers && battles[battle - 1]?.id === battle ? <button className="review-button tip-time" type="button" onClick={() => onBattle(battles[battle - 1])}>
        ▶ {clock(battles[battle - 1].start / hz)} · {uiText(locale, "fight")} #{battle}
      </button> : <h4>{uiText(locale, "gamePlan")}</h4>}
      <p>{timings(tip)}</p>
    </div>)}
    {!review.macro && <div className="coach-drill">
      <h4>{uiText(locale, "nextGameDrill")}</h4>
      <p>{timings(review.drill)}</p>
    </div>}
  </article>;
});
