import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { memo, useId, type CSSProperties } from "react";
import { teamColor } from "./replay.js";
import "./fog.css";

export type Perspective = number | "all" | null;
type Props = {
  locale: AppLanguage;
  teams: string[];
  combined: string;
  value: Perspective;
  onChange: (value: Perspective) => void;
};

// The order here is the scoreboard order, independent of tracker player ids.
const stops = [0, "all", 1] as const;
const person = "M0 19v-1.6C0 14.8 2.4 13 5 13s5 1.8 5 4.4V19z M8.1 8A3.1 3.1 0 1 1 1.9 8a3.1 3.1 0 1 1 6.2 0";

export const FogControl = memo(function FogControl({ locale, teams, combined, value, onChange }: Props) {
  const name = useId();
  const on = value !== null;
  const two = teams.length === 2;
  const selected = typeof value === "number" ? teams[value] : combined;
  const title = uiText(locale, "fogOfWar");
  const label = uiText(locale, "viewMapAs");
  const hint = uiText(locale, "startsWithAllSidesVisibleTeamVisionIs");

  return <div className="map-view-controls">
    <div className="fog-options" role="group" aria-label={uiText(locale, "mapVision")}>
      <button type="button" className="fog-toggle" title={hint} aria-description={hint}
        aria-label={title} aria-pressed={on} onClick={() => onChange(on ? null : "all")}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M2 12Q12 -2 22 12Q12 26 2 12Z" /><circle cx="12" cy="12" r="3" />
        </svg>
        <span>{title}</span>{on && <b aria-hidden="true">≈</b>}
      </button>
      {on && (two ? <div className="fog-perspective" data-side={value} style={{
        "--left-team": teamColor(0), "--right-team": teamColor(1),
      } as CSSProperties}>
        <div className="fog-switch" role="radiogroup" aria-label={label}>
          {stops.map(side => {
            const description = side === "all" ? combined
              : (side === 0 ? (uiText(locale, "left")) : (uiText(locale, "right"))) + " · " + teams[side];
            return <label key={side} className="fog-stop" title={description}>
              <input type="radio" name={name} value={side} aria-label={description}
                checked={value === side} onChange={() => onChange(side)} />
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {side === "all" ? <>
                  <path d={person} transform="translate(1 0)" fill={teamColor(0)} />
                  <path d={person} transform="translate(13 0)" fill={teamColor(1)} />
                </> : <path d={person} transform="translate(7 0)" fill="currentColor" />}
              </svg>
            </label>;
          })}
        </div>
        <span className="fog-caption" title={selected}>{selected}</span>
      </div> : <label className="fog-player" style={{ borderColor: value === "all" ? "#6e9eb6" : teamColor(value) }}>
        <select value={value} aria-label={label} title={selected} onChange={event => {
          onChange(event.target.value === "all" ? "all" : Number(event.target.value));
        }}>
          <option value="all">{combined}</option>
          {teams.map((team, i) => <option key={i} value={i}>{team}</option>)}
        </select>
      </label>)}
    </div>
  </div>;
});
