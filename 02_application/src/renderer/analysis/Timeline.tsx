import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Battle } from "../../shared/ipc/analysis.js";
import { amount } from "./ResourceRow.js";
import { battleLanes, clock, teamColor, type Replay } from "./replay.js";

type Props = {
  replay: Replay; lossCount: number; resourceTotal: string; tick: number; playing: boolean; speed: number; locale: AppLanguage;
  onToggle: () => void; onSpeed: (factor: number) => void; onSeek: (tick: number) => void;
  onBattle: (b: Battle) => void; focused?: Battle; zones: Battle[];
};

export function battleTitle(b: Battle, locale: AppLanguage) {
  const name = b.losses.length < 1 ? (uiText(locale, "possibleContact"))
    : b.losses.length >= 10 ? (uiText(locale, "majorBattle"))
    : b.losses.length === 1 ? (uiText(locale, "singleLoss"))
    : (uiText(locale, "skirmish"));
  return name + " #" + b.id;
}

export function battleSummary(replay: Replay, battle: Battle, locale: AppLanguage) {
  const { units, structures, cost } = replay.reports.get(battle)!;
  const { minerals, gas, unpriced } = cost;
  const time = clock(battle.start / replay.hz) + (battle.start === battle.end ? "" : " – " + clock(battle.end / replay.hz));
  const title = battleTitle(battle, locale) + " · " + time;
  if (!battle.losses.length) return title;
  const quantity = (uiText(locale, "unitsLost")) + units + (uiText(locale, "structuresLost")) + structures;
  const resources = (uiText(locale, "mineralsLabel")) + amount(minerals, locale) + (uiText(locale, "gasTitle")) + amount(gas, locale);
  return [title, quantity, resources + (unpriced ? " · Σ ≥ " : " · Σ ≈ ") + amount(minerals + gas, locale)].join("\n");
}

export function lossCounts(replay: Replay, battle: Battle) {
  const counts = replay.labels.map(() => 0);
  for (const index of battle.losses) counts[replay.data.events[index].team]++;
  return counts;
}
function gradient(counts: number[], total: number) {
  let left = 0;
  const colors: string[] = [];
  counts.forEach((n, i) => {
    if (!n) return;
    const next = left + n * 100 / total;
    colors.push(teamColor(i) + " " + left + "% " + next + "%");
    left = next;
  });
  return "linear-gradient(to right, " + colors.join(",") + ")";
}

export function Timeline({ replay, lossCount, resourceTotal, tick, playing, speed, locale, onToggle, onSpeed, onSeek, onBattle, zones, focused }: Props) {
  const { battles, elapsed_gameloops: duration, game_seconds: seconds } = replay.data;
  const rail = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  useLayoutEffect(() => {
    if (!rail.current) return;
    const element = rail.current;
    const watch = new ResizeObserver(() => { if (element.clientWidth) setWidth(element.clientWidth); });
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  const { marks, lanes } = useMemo(() => battleLanes(battles, duration, width), [battles, duration, width]);
  const bars = useMemo(() => marks.map(mark => {
    const { battle } = mark;
    const label = battleSummary(replay, battle, locale);
    const style = {
      "--zone": replay.zones.color.get(battle),
      left: mark.left * 100 + "%", width: mark.width * 100 + "%", top: mark.lane * 20 + 2,
      backgroundImage: battle.losses.length ? gradient(lossCounts(replay, battle), battle.losses.length) : undefined
    } satisfies CSSProperties & { "--zone": string | undefined };
    return { battle, label, style, hasLabel: mark.width * width >= 26 };
  }), [marks, replay, locale, width]);
  const previous = focused ? battles[focused.id - 2] : battles.filter(b => b.start < tick).at(-1);
  const next = focused ? battles[focused.id] : battles.find(b => b.start > tick);
  const playLabel = playing ? (uiText(locale, "pause")) : (uiText(locale, "play"));
  const interval = [5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200].find(s => seconds / s <= width / 61) ?? 14400;
  const pos = (tick / duration * 100) + "%";
  return <section className="replay-timeline" aria-label={uiText(locale, "battleTimeline")}>
    <div className="play-controls">
      <button type="button" className="review-button play-replay" title={playLabel + " · Space"} aria-label={playLabel}
        aria-pressed={playing} onClick={onToggle}>{playing ? "Ⅱ" : "▶"}</button>
      <button className="review-button" type="button" aria-label={uiText(locale, "previousFight")}
        disabled={!previous} onClick={() => previous && onBattle(previous)}>❮</button>
      <button className="review-button" type="button" aria-label={uiText(locale, "nextFight")}
        disabled={!next} onClick={() => next && onBattle(next)}>❯</button>
      <output className="replay-clock" aria-live="off"><b>{clock(tick / replay.hz)}</b> / {clock(seconds)}</output>
      <div className="speed-switch" role="group" aria-label={uiText(locale, "speed")}>
        {[1, 2, 4, 8, 16].map(factor => <button type="button" key={factor} aria-pressed={speed === factor}
          onClick={() => onSpeed(factor)}>{factor}×</button>)}
      </div>
      <span className="timeline-summary">
        <span className="match-counts">
          {uiText(locale, "events")} <b>{battles.length}</b> · {uiText(locale, "losses")}{" "}
          <b className="match-loss-count" title={uiText(locale, "upToThisTimeFullMatch")}>
            {lossCount}/{replay.data.events.length}
          </b>
        </span>
        <span className="total-loss" title={uiText(locale, "mineralsAndGasLostByAllTeamsUp")}>
          {uiText(locale, "resourcesLostLabel")} <b>Σ {resourceTotal}</b>
        </span>
      </span>
    </div>
    <div className="scrubber" ref={rail} style={{ "--progress": pos } as CSSProperties}>
      <input type="range" min={0} max={duration} value={Math.floor(tick)} step={1} aria-label={uiText(locale, "matchTime")}
        aria-valuetext={clock(tick / replay.hz)} onChange={e => onSeek(Number(e.target.value))} />
      <div className="time-stamps" aria-hidden="true">
        {Array.from({ length: Math.ceil(seconds / interval) }, (_, i) => i * interval)
          .filter(time => time === 0 || time / seconds < 1 - 52 / width)
          .map(time => <span key={time} style={{ left: (time / seconds * 100) + "%" }}>{clock(time)}</span>)}
        <span>{clock(seconds)}</span>
      </div>
      <div className="battle-track">
        <div className="battle-rows" style={{ height: lanes * 20 + 4 }}>
          {bars.map(({ battle, label, style, hasLabel }) =>
            <button type="button" key={battle.id} title={label} aria-label={label} className="battle-mark"
              data-major={battle.losses.length >= 10} data-contact={!battle.losses.length}
              data-active={zones.includes(battle)} aria-pressed={focused?.id === battle.id} style={style} onClick={() => onBattle(battle)}>
              {hasLabel && battle.id}
            </button>)}
          <i className="time-cursor" aria-hidden="true" />
        </div>
      </div>
    </div>
  </section>;
}
