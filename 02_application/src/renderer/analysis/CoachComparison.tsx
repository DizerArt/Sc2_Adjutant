import { displayModel, money } from "./providers.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import type { CoachModel, CoachRun, CoachUsage } from "../../shared/ipc/analysis.js";

type Props = {
  runs: CoachRun[]; models: CoachModel[]; selected?: CoachRun;
  locale: AppLanguage; disabled: boolean; onSelect: (run: CoachRun) => void;
};

/** Compare the latest result per model. Keep repeats individually accessible. */
export function splitRuns(runs: CoachRun[]) {
  const latest = new Map<string, CoachRun>();
  const earlier: CoachRun[] = [];
  for (const run of runs) {
    if (latest.has(run.model)) earlier.push(run);
    else latest.set(run.model, run);
  }
  return { latest: [...latest.values()], earlier };
}

export function totalUsage(runs: CoachRun[]) {
  let tokens = 0, dollars = 0;
  let priced = true, estimated = false;
  for (const { usage } of runs) {
    if (usage?.total == null) return null;
    tokens += usage.total;
    const cost = usage.billedUsd ?? usage.estimatedUsd;
    if (cost == null) priced = false;
    else {
      dollars += cost;
      if (usage.billedUsd == null) estimated = true;
    }
  }
  return { tokens, costUsd: priced ? dollars : null, estimated: priced && estimated };
}

function Details({ usage, locale }: { usage: CoachUsage; locale: AppLanguage }) {
  return <div className="token-details">
    {usage.cached != null && <span>{uiText(locale, "cachedInput")} <b>{usage.cached}</b></span>}
    {!!usage.written && <span>{uiText(locale, "cacheWrites")} <b>{usage.written}</b></span>}
    {usage.reasoning != null && <span>{uiText(locale, "reasoning")} <b>{usage.reasoning}</b></span>}
  </div>;
}

export function CoachComparison({ runs, models, selected, locale, disabled, onSelect }: Props) {
  if (!runs.length) return null;
  const { latest, earlier } = splitRuns(runs);
  const sum = runs.length > 1 ? totalUsage(runs) : null;
  const time = new Intl.DateTimeFormat(uiText(locale, "dateLocale"), { dateStyle: "short", timeStyle: "short" });
  const row = (run: CoachRun) => (
    <button className="coach-run" type="button" key={run.id} aria-pressed={selected?.id === run.id} disabled={disabled}
      onClick={() => onSelect(run)} title={time.format(new Date(run.createdAt))}>
      <span className="run-name">{displayModel(run.model, models)}{!run.review && " ⚠"}</span>
      <span className="run-cost">{money(run.usage?.billedUsd ?? run.usage?.estimatedUsd, run.usage?.billedUsd == null)}</span>
      <span>{uiText(locale, "in")} <b>{run.usage?.input ?? "—"}</b></span>
      <span>{uiText(locale, "out")} <b>{run.usage?.output ?? "—"}</b></span>
      <span>{uiText(locale, "total")} <b>{run.usage?.total ?? "—"}</b></span>
    </button>
  );
  return <section className="coach-comparison" aria-label={uiText(locale, "modelComparison")}>
    <h4>{uiText(locale, "apiCurrentMatch")}</h4>
    {latest.map(row)}
    {earlier.length > 0 && <details>
      <summary>{uiText(locale, "earlierRuns")} · {earlier.length}</summary>
      {earlier.map(run => <div key={run.id}><small>{time.format(new Date(run.createdAt))}</small>{row(run)}</div>)}
    </details>}
    {sum && <div className="token-total">
      <span>{runs.length === 50 ? (uiText(locale, "last50")) : (uiText(locale, "runs")) + runs.length}</span>
      <b>Σ {sum.tokens.toLocaleString(uiText(locale, "numberLocale"))}</b>
      {sum.costUsd !== null && <span>{money(sum.costUsd, sum.estimated)}</span>}
    </div>}
    {selected && <>
      {selected.usage?.total != null && <Details usage={selected.usage} locale={locale} />}
      {selected.usage?.total == null && <small>{uiText(locale, "usageWasNotAvailableFromTheApi")}</small>}
      {selected.tracked === false && <small role="alert">{uiText(locale, "coachLostUsage")}</small>}
      {!selected.saved && <small role="alert">{uiText(locale, "couldNotSaveThisResponseToDisk")}</small>}
    </>}
    <small>{uiText(locale, "latestRunPerModelSelectARowTo")}</small>
  </section>;
}
