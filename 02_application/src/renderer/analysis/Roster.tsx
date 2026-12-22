import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { useId, useState, type CSSProperties } from "react";
import { cocoonProducts } from "../../shared/sc2-morphs.js";
import type { ReplayPlayer } from "../../shared/ipc/analysis.js";
import type { Roster as PlayerCounts } from "./army.js";
import type { Positions } from "./positions.js";
import { clock, shownName, teamColor, unitLabel, type Frame, type Replay } from "./replay.js";
import { RosterEconomy } from "./RosterEconomy.js";
import { ResourceRow } from "./ResourceRow.js";
import { productionAt, researchLabel, type Group } from "./roster-data.js";
import { CatalogIcon, ResearchLevel } from "./UnitIcon.js";

type Props = {
  frame: Frame; replay: Replay; tick: number; locale: AppLanguage; visible: boolean;
  positions?: Positions; onRefineOrders?: () => void;
};
const kindText = {
  unit: ["Units", "Юниты", "Einheiten"],
  upgrade: ["Upgrades", "Улучшения", "Upgrades"],
  building: ["Structures", "Здания", "Gebäude"]
} as const;
const orderKinds = ["unit", "upgrade", "building"] as const;
const color = (p: ReplayPlayer) => ({ "--player": teamColor(p.team) } as CSSProperties);
const total = (rows: Group[]) => rows.reduce((sum, row) => sum + row.count, 0);

function QueueMark() {
  return <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.4" /><path d="M8 4V8L11 10" /></svg>;
}

function Order({ group, locale, exact }: { group: Group; locale: AppLanguage; exact: boolean }) {
  const { name, kind, count, queued, progress } = group;
  const label = kind === "upgrade" ? researchLabel(name, locale) : unitLabel(name, locale);
  const state = queued ? (uiText(locale, "queuedLabel")) : (uiText(locale, "inProgress"));
  const values = progress.filter((value): value is number => value !== null).sort((a, b) => b - a);
  const detail = values.length ? " · " + (exact ? "" : "≈ ") + values.map(n => Math.min(99, Math.floor(n * 100)) + "%").join(", ") : "";
  const title = label + (kind === "upgrade" && count === 1 ? "" : " ×" + count) + " · " + state + detail;
  const bars = !queued && <div className="order-bars" aria-hidden="true">
    {values.length ? values.slice(0, 8).map((value, index) =>
      <span key={index}><i style={{ width: Math.max(1, value * 100) + "%" }} /></span>
    ) : <span className="order-active" />}
  </div>;
  return <div className="order-row roster-tile" role="listitem"
    data-queued={queued} data-order={name} title={title} aria-label={title}>
    <CatalogIcon name={name} />
    {queued && <QueueMark />}
    {kind === "upgrade" ? <ResearchLevel name={name} /> : <b>{count}</b>}
    {bars}
  </div>;
}

function PlayerQueue({ player, groups, locale, exact }: {
  player: ReplayPlayer; groups: Group[]; locale: AppLanguage; exact: boolean;
}) {
  const name = shownName(player.name);
  return <article className="player-queue" style={color(player)} data-player={player.pid}>
    <header><strong title={name}>{name}</strong><b>{total(groups)}</b></header>
    {!groups.length && <span className="order-empty">{uiText(locale, "noOrders")}</span>}
    {orderKinds.map(kind => {
      const rows = groups.filter(g => g.kind === kind).sort((a, b) => Number(a.queued) - Number(b.queued));
      if (!rows.length) return null;
      const label = kindText[kind][localeIndex(locale)];
      return <div key={kind} className="order-kind" data-kind={kind}>
        <strong>{label}</strong>
        <div role="list" aria-label={label} className="roster-tiles">
          {rows.map(group => <Order key={group.name + Number(group.queued)} group={group} locale={locale} exact={exact} />)}
        </div>
      </div>;
    })}
  </article>;
}

type Ready = Frame["players"];
type Section = "unit" | "building";

function Total({ counts, kind, locale }: { counts: PlayerCounts; kind: Section; locale: AppLanguage }) {
  const rows = kind === "unit" ? counts.units : counts.structures;
  const ov = kind === "unit" ? counts.overlords : 0;
  const n = [...rows.values()].reduce((sum, value) => sum + value, 0) - ov;
  return <>{n}{ov > 0 && <span className="ov-count"
    title={uiText(locale, "overlordsAndOverseers")}> +{ov} (ov)</span>}</>;
}

function Tiles({ counts, label, locale, group }: {
  counts: Map<string, number>; label: string; locale: AppLanguage; group?: "morphs" | "hallucinations";
}) {
  if (!counts.size) return null;
  const sorted = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return <div className="roster-tiles" data-group={group} role="list" aria-label={label}>
    {sorted.map(([unit, n]) => {
      const product = group === "morphs" ? cocoonProducts.get(unit) : undefined;
      const prefix = product ? (uiText(locale, "cocoon"))
        : group === "hallucinations" ? (uiText(locale, "hallucinationTitle")) : "";
      const title = prefix + unitLabel(product ?? unit, locale) + " ×" + n;
      return <div className="roster-tile" role="listitem" key={unit} data-unit={unit}
        title={title} aria-label={title}>
        <CatalogIcon name={unit} />
        {product && <span className="morph-target" data-into={product} aria-hidden="true"><CatalogIcon name={product} /></span>}
        <b>{n}</b>
      </div>;
    })}
  </div>;
}

function Comparison({ players, summary, kind, locale }: {
  players: ReplayPlayer[]; summary: Ready; kind: Section; locale: AppLanguage;
}) {
  return <div className="roster-counts">
    {players.map(p => {
      const counts = summary.get(p.pid)!;
      const units = kind === "unit";
      const rows = units ? counts.units : counts.structures;
      const name = shownName(p.name);
      const morphs = uiText(locale, "larvaeCocoons");
      const copies = uiText(locale, "hallucinations");
      return <article className="roster-player" style={color(p)} key={p.pid} data-player={p.pid} data-supply={units ? counts.army : undefined}>
        <header><strong title={name}>{name}</strong>
          {players.length > 2 && <b><Total counts={counts} kind={kind} locale={locale} /></b>}
        </header>
        <ResourceRow kind={units ? "army" : "structure"} value={units ? counts : counts.structureCost} locale={locale} />
        <Tiles counts={rows} label={name + " · " + kindText[kind][localeIndex(locale)]} locale={locale} />
        {!rows.size && <span className="roster-none">—</span>}
        {units && counts.morphs.size > 0 && <>
          <h5>{morphs}</h5>
          <Tiles counts={counts.morphs} label={morphs} group="morphs" locale={locale} />
        </>}
        {units && counts.hallucinations.size > 0 && <>
          <h5 className="roster-illusions">{copies}</h5>
          <Tiles counts={counts.hallucinations} label={copies} group="hallucinations" locale={locale} />
        </>}
      </article>;
    })}
  </div>;
}

export function Roster({ replay, frame, tick, locale, visible, positions, onRefineOrders }: Props) {
  // Keep the user's choice across seeks, tab changes and position upgrades.
  const [collapsed, setCollapsed] = useState({ unit: false, building: false });
  const uid = useId();
  if (!visible) return null;
  const players = replay.data.players;
  const exact = !!positions?.production;
  const rows = positions?.production ?? replay.data.story.production ?? [];
  const now = exact ? Math.min(tick, positions!.lastTick) : tick;
  const production = productionAt(rows, now, replay.data.elapsed_gameloops, exact, frame.units);
  const ready = frame.players;
  const hint = exact
    ? (uiText(locale, "ordersFromTheLocalSc2Simulation"))
    : rows.length ? (uiText(locale, "estimatedFromReplayEventsCancelledOrUnfinishedOrders"))
      : (uiText(locale, "onlyConstructionAndWarpInsAreAvailable"));
  return <section className="army-list" aria-label={uiText(locale, "roster")}>
    <section className="roster-production" data-source={exact ? "sc2" : "tracker"}>
      <header className="production-heading">
        <h4>{uiText(locale, "production")}</h4>
        <span title={hint}>{exact ? "SC2" : (uiText(locale, "replay"))}</span>
        <time>{clock(tick / replay.hz)}</time>
      </header>
      <div className="production-cards">
        {players.map(p => <PlayerQueue key={p.pid} player={p} groups={[...(production.get(p.pid)?.values() ?? [])]}
          locale={locale} exact={exact} />)}
      </div>
      <div className="order-legend">
        <span><i />{uiText(locale, "inProgress")}</span>
        <span><QueueMark />{uiText(locale, "queuedLabel")}</span>
      </div>
      {!exact && <small className="roster-hint">{hint}</small>}
      {!exact && positions && onRefineOrders && <button className="review-button refine-orders" type="button" onClick={onRefineOrders}
        title={uiText(locale, "runSc2InTheBackgroundAgainToInclude")}>
        {uiText(locale, "refineOrdersInSc2")}
      </button>}
    </section>
    {(["unit", "building"] as const).map(kind => {
      const label = kindText[kind][localeIndex(locale)], id = uid + "-" + kind;
      return <section className="roster-section" data-category={kind} key={kind}>
        <button type="button" className="roster-disclosure" aria-controls={id} aria-expanded={!collapsed[kind]}
          onClick={() => setCollapsed(prev => ({ ...prev, [kind]: !prev[kind] }))}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6l5 5 5-5" /></svg>
          {label}
          {players.length <= 2 && <span className="roster-totals">{players.map(p =>
            <b key={p.pid} style={color(p)} title={shownName(p.name)}>
              <Total counts={ready.get(p.pid)!} kind={kind} locale={locale} />
            </b>)}</span>}
        </button>
        <div id={id} hidden={collapsed[kind]}>
          <Comparison summary={ready} players={players} locale={locale} kind={kind} />
        </div>
      </section>;
    })}
    <RosterEconomy replay={replay} frame={frame} locale={locale} />
  </section>;
}
