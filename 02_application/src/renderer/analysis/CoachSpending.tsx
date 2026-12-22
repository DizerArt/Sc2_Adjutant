import { useEffect, useState } from "react";
import type { AnalysisBridge, CoachModel, ProviderId, Spending, UsagePeriod } from "../../shared/ipc/analysis.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { money, providerIds, providerOf, providers } from "./providers.js";

type Service = ProviderId | "all";
type Kind = Spending["kind"] | "all";
type Row = Omit<Spending, "kind">;
type Sort = "cost" | "tokens" | "requests";

const fields = ["requests", "metered", "input", "output", "billedCount", "billedUsd", "estimatedCount", "estimatedUsd"] as const;
function empty(model: string): Row {
  return { model, requests: 0, metered: 0, input: 0, output: 0, billedCount: 0, billedUsd: 0, estimatedCount: 0, estimatedUsd: 0 };
}
function price(row: Row) {
  return row.billedCount + row.estimatedCount ? row.billedUsd + row.estimatedUsd : null;
}
export function usageTotals(rows: Spending[], kind: Kind, sort: Sort, service: Service = "all") {
  const groups = new Map<string, Row>();
  const total = empty("");
  for (const row of rows) {
    if (service !== "all" && providerOf(row.model) !== service) continue;
    if (kind !== "all" && row.kind !== kind) continue;
    const value = groups.get(row.model) ?? empty(row.model);
    for (const key of fields) {
      total[key] += row[key];
      value[key] += row[key];
    }
    groups.set(row.model, value);
  }
  const rank = (v: Row) => sort === "cost" ? price(v) ?? -1 : sort === "tokens" ? v.input + v.output : v.requests;
  return { total, models: [...groups.values()].sort((a, b) => rank(b) - rank(a) || a.model.localeCompare(b.model)) };
}

function Cost({ row, locale }: { row: Row; locale: AppLanguage }) {
  const n = row.requests - row.billedCount - row.estimatedCount;
  return <>
    <b>{money(price(row), row.estimatedCount > 0)}</b>
    {n > 0 && <small>{uiText(locale, "apiUnknown")} · {n}</small>}
  </>;
}

type SummaryProps = { rows: Spending[]; models: CoachModel[]; locale: AppLanguage; kind: Kind; sort: Sort; service?: Service };
export function SpendingSummary({ rows, models, locale, kind, sort, service }: SummaryProps) {
  const { models: groups, total } = usageTotals(rows, kind, sort, service);
  const number = new Intl.NumberFormat(uiText(locale, "numberLocale"));
  const count = (n: number) => number.format(n);
  const tokens = (row: Row, n: number) => row.metered ? count(n) : "—";
  if (!groups.length) return <p className="usage-empty">{uiText(locale, "apiEmpty")}</p>;
  return <>
    <div className="usage-totals">
      <div><span>{uiText(locale, "apiRequests")}</span><b>{count(total.requests)}</b></div>
      <div><span>{uiText(locale, "apiUsageTotal")}</span><b>{tokens(total, total.input + total.output)}</b>
        {total.metered < total.requests && <small>{uiText(locale, "apiMissingCounts")} · {total.requests - total.metered}</small>}
      </div>
      <div><span>{uiText(locale, "apiSpend")}</span><Cost row={total} locale={locale} /></div>
    </div>
    <div className="usage-breakdown">
      {total.billedCount > 0 && <span>{uiText(locale, "apiCharged")} <b>{money(total.billedUsd)}</b></span>}
      {total.estimatedCount > 0 && <span>{uiText(locale, "apiEstimate")} <b>{money(total.estimatedUsd, true)}</b></span>}
    </div>
    <table className="usage-table" aria-label={uiText(locale, "apiSpending")}>
      <thead><tr>
        {(["apiModel", "apiRequests", "input", "output", "total", "apiSpend"] as const).map(col =>
          <th scope="col" key={col}>{uiText(locale, col)}</th>)}
      </tr></thead>
      <tbody>{groups.map(row => {
        const name = models.find(m => m.id === row.model)?.label ?? row.model.replace(/^[a-z]+:/, "");
        return <tr key={row.model}>
          <th scope="row"><small>{providers[providerOf(row.model)]}</small>{name}</th>
          <td data-label={uiText(locale, "apiRequests")}>{count(row.requests)}</td>
          <td data-label={uiText(locale, "input")}>{tokens(row, row.input)}</td>
          <td data-label={uiText(locale, "output")}>{tokens(row, row.output)}</td>
          <td data-label={uiText(locale, "total")}><b>{tokens(row, row.input + row.output)}</b>
            {row.metered < row.requests && <small>{uiText(locale, "apiMissingCounts")} · {row.requests - row.metered}</small>}</td>
          <td data-label={uiText(locale, "apiSpend")}><Cost row={row} locale={locale} /></td>
        </tr>;
      })}</tbody>
    </table>
  </>;
}

export function CoachSpending({ api, models, locale }: Pick<SummaryProps, "locale" | "models"> & { api: AnalysisBridge }) {
  const [period, setPeriod] = useState<UsagePeriod>("all");
  const [kind, setKind] = useState<Kind>("all");
  const [service, setService] = useState<Service>("all");
  const [sort, setSort] = useState<Sort>("cost");
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<{ period: UsagePeriod; rows: Spending[] | null; revision: number }>();
  useEffect(() => {
    let live = true;
    void api.coachUsage(period).then(rows => { if (live) setData({ period, rows, revision }); },
      () => { if (live) setData({ period, rows: null, revision }); });
    return () => { live = false; };
  }, [api, period, revision]);
  const loading = data?.period !== period || data.revision !== revision;
  return <section className="usage-ledger" aria-label={uiText(locale, "apiSpending")}>
    <div className="usage-filters">
      <label>{uiText(locale, "apiPeriod")}
        <select value={period} onChange={e => setPeriod(e.target.value as UsagePeriod)}>
          <option value="all">{uiText(locale, "apiAllTime")}</option>
          <option value="month">{uiText(locale, "apiMonth")}</option>
          <option value="today">{uiText(locale, "apiToday")}</option>
        </select>
      </label>
      <label>{uiText(locale, "apiProvider")}
        <select value={service} onChange={e => setService(e.target.value as Service)}>
          <option value="all">{uiText(locale, "apiAllProviders")}</option>
          {providerIds.map(id => <option value={id} key={id}>{providers[id]}</option>)}
        </select>
      </label>
      <label>{uiText(locale, "apiPurpose")}
        <select value={kind} onChange={e => setKind(e.target.value as Kind)}>
          <option value="all">{uiText(locale, "apiAllKinds")}</option>
          <option value="review">{uiText(locale, "apiReviews")}</option>
          <option value="tags">{uiText(locale, "apiTags")}</option>
        </select>
      </label>
      <label>{uiText(locale, "apiSort")}
        <select value={sort} onChange={e => setSort(e.target.value as Sort)}>
          <option value="cost">{uiText(locale, "apiSpend")}</option>
          <option value="tokens">{uiText(locale, "apiUsageTotal")}</option>
          <option value="requests">{uiText(locale, "apiRequests")}</option>
        </select>
      </label>
      <button type="button" className="review-button" disabled={loading} onClick={() => refresh(i => i + 1)}>
        {uiText(locale, "apiRefresh")}
      </button>
    </div>
    {loading ? <p role="status">…</p> : data?.rows ?
      <SpendingSummary {...{ rows: data.rows, models, locale, kind, sort, service }} /> : <p role="alert">{uiText(locale, "apiLoadError")}</p>}
    <div className="usage-notes">
      <p>{uiText(locale, "apiLedgerInfo")}</p>
      <p>{uiText(locale, "apiLedgerCosts")}</p>
    </div>
  </section>;
}
