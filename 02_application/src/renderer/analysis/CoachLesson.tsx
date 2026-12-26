import type { ReactNode } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { Battle, CoachMacro, CoachReview } from "../../shared/ipc/analysis.js";
import { uiText } from "../messages.js";
import "./coach-lesson.css";

type Props = {
  review: CoachReview; macro: CoachMacro; locale: AppLanguage;
  battles: Battle[]; onBattle: (battle: Battle) => void;
  time: (stamp: string) => ReactNode; timings: (text: string) => ReactNode;
};

// A short, actionable debrief first. Build tables and level estimates are
// independent reference material, accessible below the lesson.
export function CoachLesson({ review, macro, locale, battles, onBattle, time, timings }: Props) {
  const signal = {
    fix: uiText(locale, "coachChange"),
    keep: uiText(locale, "coachRepeat"),
    context: uiText(locale, "coachContext"),
  };
  const labels = {
    workers: uiText(locale, "workersIncome"),
    production: uiText(locale, "armyProduction"),
    bases: uiText(locale, "expansions"),
    supply: uiText(locale, "supplyBlocks"),
    spending: uiText(locale, "coachSpending"),
  };
  const grades = {
    improve: uiText(locale, "coachImprove"),
    strong: uiText(locale, "coachStrong"),
    sound: uiText(locale, "coachSound"),
    unknown: uiText(locale, "coachUnknown"),
  };
  const order = { improve: 0, strong: 1, sound: 2, unknown: 3 };
  const sections = (Object.keys(labels) as (keyof CoachMacro)[])
    .filter(field => macro[field])
    .sort((a, b) => order[macro[a].grade] - order[macro[b].grade]);

  return <>
    <section className="coach-summary">
      <h4>{uiText(locale, "summary")}</h4>
      <p>{timings(review.summary)}</p>
    </section>
    <section className="coach-drill">
      <h4>{uiText(locale, "nextGameDrill")}</h4>
      <p>{timings(review.drill)}</p>
    </section>
    <section className="lesson-decisions">
      <h4>{uiText(locale, "coachDecisions")}</h4>
      <ol>
        {review.advice.map((moment, i) => {
          if (!("signal" in moment)) return null;
          const fight = moment.battle > 0 && battles.find(b => b.id === moment.battle);
          return <li key={i} data-signal={moment.signal}>
            <div className="lesson-anchor">
              {time(moment.at)}
              <strong>{signal[moment.signal]}</strong>
              {fight && <button className="lesson-fight" type="button" onClick={() => onBattle(fight)}>
                {uiText(locale, "fight")} #{fight.id}
              </button>}
            </div>
            <p className="lesson-play">{timings(moment.play)}</p>
            <p>{timings(moment.why)}</p>
            <p className="lesson-tip">{timings(moment.tip)}</p>
          </li>;
        })}
      </ol>
    </section>
    <section className="lesson-macro">
      <h4>{uiText(locale, "coachMacro")}</h4>
      {sections.map(field => {
        const { grade, note } = macro[field];
        return <details key={field} data-grade={grade} open={grade === "improve"}>
          <summary><span>{labels[field]}</span><strong>{grades[grade]}</strong></summary>
          <p>{timings(note)}</p>
        </details>;
      })}
    </section>
  </>;
}
