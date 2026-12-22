import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { CatalogIcon } from "./UnitIcon.js";
import { workerName } from "./replay.js";

const format = {
  ru: new Intl.NumberFormat("ru-RU"),
  en: new Intl.NumberFormat("en-US"),
  de: new Intl.NumberFormat("de-DE"),
};
export const amount = (n: number | null, locale: AppLanguage) => n === null ? "—" : format[locale].format(n);

const armyHint = (locale: AppLanguage) => uiText(locale, "supplyUsedByTheReadyArmyExcludesWorkers");

export function Workforce({ workers, army, race, locale }: {
  workers: number; army: number; race?: string | null; locale: AppLanguage;
}) {
  const basic = race === "Protoss" ? "Zealot" : race === "Zerg" ? "Zergling" : "Marine";
  const worker = workerName(race);
  const supply = amount(army, locale);
  return <span className="workforce">
    <span className="workers" title={uiText(locale, "workersExcludingMules")}
      aria-label={(uiText(locale, "workersTitle")) + workers} data-unit={worker}><CatalogIcon name={worker} />{workers}</span>
    <i aria-hidden="true">/</i>
    <span className="army-supply" title={armyHint(locale)} aria-label={(uiText(locale, "armySupply")) + supply}
      data-unit={basic}><CatalogIcon name={basic} /><b>{supply}</b></span>
  </span>;
}

export type Resources = { minerals: number | null; gas: number | null; unpriced?: number };
export function sumResources({ minerals, gas }: Resources) {
  return minerals === null || gas === null ? null : minerals + gas;
}

export function priceNote(locale: AppLanguage, missing = 0) {
  const note = uiText(locale, "estimatedFromUnitAndStructurePricesIncludingConstruction");
  if (!missing) return note;
  return note + (uiText(locale, "unpricedObjects")) + missing;
}

export function ResourceFigures({ value, locale, estimate = false }: { value: Resources; locale: AppLanguage; estimate?: boolean }) {
  const { minerals, gas, unpriced } = value;
  const total = sumResources(value);
  const approximate = estimate && total !== null;
  const prefix = unpriced ? (uiText(locale, "atLeast"))
    : approximate ? (uiText(locale, "about")) : (uiText(locale, "totalLabel"));
  return <>
    <span aria-label={(uiText(locale, "mineralsLabel")) + amount(minerals, locale)}><i className="mineral-symbol" />{amount(minerals, locale)}</span>
    <span aria-label={(uiText(locale, "gasLabel")) + amount(gas, locale)}><i className="gas-symbol" />{amount(gas, locale)}</span>
    <strong aria-label={prefix + amount(total, locale)}>Σ {unpriced ? "≥ " : approximate ? "≈ " : ""}{amount(total, locale)}</strong>
  </>;
}

type Props = {
  kind: "army" | "structure" | "loss";
  value: Resources;
  locale: AppLanguage;
};

export function ResourceRow({ kind, value, locale }: Props) {
  const { minerals, gas } = value;
  const total = sumResources(value);
  const army = kind === "army", building = kind === "structure";
  const label = army ? (uiText(locale, "armyCost"))
    : building ? (uiText(locale, "structureCost")) : (uiText(locale, "lost"));
  const title = army
    ? (uiText(locale, "mineralsAndGasInTheReadyArmyAt"))
    : building ? (uiText(locale, "costOfCompletedStructuresIncludingThePreviousForm"))
    : (uiText(locale, "lossesAtTheLatestGameSnapshotTotalMinerals"));
  return <div className={"resource-row " + (army ? "army-value" : building ? "structure-value" : "team-resource-loss")}
    title={title} data-minerals={minerals} data-gas={gas} data-total={total}>
    <em>{label}</em>
    {army && <em className="short-value-label">{uiText(locale, "cost")}</em>}
    <ResourceFigures value={value} locale={locale} />
  </div>;
}
