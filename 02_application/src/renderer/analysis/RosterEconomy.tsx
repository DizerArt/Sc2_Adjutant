import { raceLabel } from "../i18n.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import type { CSSProperties } from "react";
import type { ReplayPlayer } from "../../shared/ipc/analysis.js";
import { amount, priceNote, ResourceFigures, sumResources, type Resources } from "./ResourceRow.js";
import { clock, shownName, teamColor, type Frame, type Replay } from "./replay.js";

const unknown = { minerals: null, gas: null };
const zero = { minerals: 0, gas: 0, unpriced: 0 };

// A single-player team's cumulative loss counter is also the player's. Never
// substitute an entire team's loss for one member of a legacy team replay.
export function playerResources(frame: Frame, player: ReplayPlayer, solo: boolean) {
  const stats = frame.economy.get(player.pid);
  const losses = frame.casualties.get(player.pid);
  const team = solo ? frame.resources[player.team] : undefined;
  return {
    units: losses?.units ?? 0, structures: losses?.structures ?? 0,
    unitCost: losses?.unitCost ?? zero, structureCost: losses?.structureCost ?? zero,
    collected: stats?.collected ?? unknown,
    lost: { minerals: stats?.lost_minerals ?? team?.minerals ?? null, gas: stats?.lost_gas ?? team?.gas ?? null },
    bank: stats ?? unknown, tick: stats?.tick,
  };
}

function figures(value: Resources, locale: AppLanguage) {
  return (uiText(locale, "mineralsLabel")) + amount(value.minerals, locale) + (uiText(locale, "gasTitle")) + amount(value.gas, locale);
}

export function RosterEconomy({ replay, frame, locale }: { replay: Replay; frame: Frame; locale: AppLanguage }) {
  const { players } = replay.data;
  const rows = players.map(p => ({
    player: p, name: shownName(p.name),
    ...playerResources(frame, p, players.filter(other => other.team === p.team).length === 1),
  }));
  const counts = [
    ["units", "unitCost", uiText(locale, "units")],
    ["structures", "structureCost", uiText(locale, "structures")],
  ] as const;
  const resources = [
    ["collected", uiText(locale, "collected")],
    ["lost", uiText(locale, "resourcesLost")],
    ["bank", uiText(locale, "unspent")],
  ] as const;
  return <footer className="roster-footer">
    <h4>{uiText(locale, "lossesResources")}</h4>
    {Array.from({ length: Math.ceil(rows.length / 2) }, (_, index) => {
      const pair = rows.slice(index * 2, index * 2 + 2);
      return <table key={index} aria-label={pair.map(row => row.name).join(" / ")}>
        <thead><tr>
          <th scope="col">{uiText(locale, "losses")}</th>
          {pair.map(({ player: p, name }) => <th key={p.pid} scope="col" style={{ "--player": teamColor(p.team) } as CSSProperties}>
            <strong title={name + (p.race ? " · " + raceLabel(p.race, locale) : "")}>{name}</strong>
            {p.race && <span className="ledger-race">{raceLabel(p.race, locale)}</span>}
            {p.result && <span className="match-outcome" data-result={p.result}>
              {p.result === "win" ? (uiText(locale, "victory")) : (uiText(locale, "defeat"))}</span>}
          </th>)}
        </tr></thead>
        <tbody>
          {counts.map(([kind, cost, label]) => <tr key={kind} data-casualties={kind}>
            <th scope="row">{label}</th>
            {pair.map(row => {
              const price = row[cost];
              return <td key={row.player.pid} data-player={row.player.pid} data-count={row[kind]}
                title={figures(price, locale) + " · " + priceNote(locale, price.unpriced)}>
                <b>×{row[kind]}</b>
                {row[kind] > 0 && <small>Σ {price.unpriced ? "≥" : "≈"} {amount(sumResources(price), locale)}</small>}
              </td>;
            })}
          </tr>)}
          {resources.map(([kind, label]) => <tr key={kind} data-economy={kind}>
            <th scope="row">{label}</th>
            {pair.map(row => {
              const value = row[kind];
              return <td key={row.player.pid} data-player={row.player.pid} data-total={sumResources(value)}
                title={figures(value, locale) + (row.tick == null ? "" : " · " + clock(row.tick / replay.hz))}>
                <span className="resource-row"><ResourceFigures value={value} locale={locale} estimate={kind === "collected"} /></span>
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>;
    })}
    <small className="ledger-note">{uiText(locale, "countsLossesToOpponentsTheirEstimatedCostCan")}</small>
    {replay.data.story.tracker_revision === 1 && <small>{uiText(locale, "olderDataCanIncludeHallucinations")}</small>}
  </footer>;
}
