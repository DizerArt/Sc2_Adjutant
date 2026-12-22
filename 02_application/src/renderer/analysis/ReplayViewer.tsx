import { uiText } from "../messages.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AnalysisBridge, Battle } from "../../shared/ipc/analysis.js";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { CoachPanel } from "./CoachPanel.js";
import { BattleList } from "./BattleList.js";
import { ArmyIcons } from "./UnitIcon.js";
import { researchByTeam, TeamUpgrades } from "./TeamUpgrades.js";
import { Roster } from "./Roster.js";
import { teamForces } from "./army.js";
import { amount, ResourceRow, Workforce } from "./ResourceRow.js";
import { ReplayMap } from "./ReplayMap.js";
import { Timeline } from "./Timeline.js";
import { resourceLosses, teamBalance, teamColor, upperBound, type Replay } from "./replay.js";
import type { Positions } from "./positions.js";

type Props = {
  positions?: Positions;
  onRefineOrders?: () => void;
  api: AnalysisBridge; replay: Replay; active: boolean; language: AppLanguage;
  playerName?: string; onSettings: () => void;
};

type Side = "battles" | "roster" | "coach";
export function ReplayViewer({ api, replay, positions, active, language, playerName, onSettings, onRefineOrders }: Props) {
  const locale = language;
  const { elapsed_gameloops: duration, players } = replay.data;
  const upgrades = useMemo(() => researchByTeam(replay.data.story.events, players, replay.labels.length), [replay, players]);
  const [tick, setTick] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [jump, setJump] = useState<{ battle?: Battle; number: number }>({ number: 0 });
  const [side, setSide] = useState<Side>("battles");
  const [wide, setWide] = useState(false);
  const frame = useMemo(() => replay.frame(tick, positions), [replay, tick, positions]);
  const zones = replay.zones.at(tick);
  const focused = jump.battle && zones.includes(jump.battle) ? jump.battle : zones[0];
  const seek = useCallback((target: number) => {
    setTick(Math.max(0, Math.min(duration, Math.round(target))));
    setJump(j => j.battle ? { number: 0 } : j);
  }, [duration]);
  const jumpToUpgrade = useCallback((target: number) => {
    setPlaying(false);
    seek(target);
  }, [seek]);
  const toggle = useCallback(() => {
    if (!playing && tick >= duration) seek(0);
    setPlaying(p => !p);
  }, [duration, playing, tick, seek]);
  const go = useCallback((battle: Battle) => {
    setTick(battle.start);
    setPlaying(false);
    setJump(j => ({ battle, number: j.number + 1 }));
  }, []);
  const seekSeconds = useCallback((seconds: number) => {
    setPlaying(false);
    seek(seconds * replay.hz);
  }, [seek, replay.hz]);
  const selectBattle = useCallback((b: Battle) => { go(b); setSide("battles"); }, [go]);

  const finished = tick >= duration;
  useEffect(() => {
    if (!active || finished) setPlaying(false);
  }, [active, finished]);
  useEffect(() => {
    const pause = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener("visibilitychange", pause);
    return () => document.removeEventListener("visibilitychange", pause);
  }, []);
  // Keep the display clock fractional so a 60 Hz repaint can sample a
  // segment between game loops. Lifecycle events still use the original ticks.
  useEffect(() => {
    if (!playing || !active) return;
    let last = performance.now(), handle: number;
    function advance(now: number) {
      const delta = Math.max(0, now - last) * speed * replay.hz / 1000;
      last = now;
      if (delta) setTick(previous => Math.min(previous + delta, duration));
      handle = requestAnimationFrame(advance);
    }
    handle = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(handle);
  }, [playing, active, speed, replay.hz, duration]);
  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || (e.target instanceof Element && e.target.closest("dialog,input,select,textarea,[contenteditable=true]"))) return;
      if (e.code === "Space" && !(e.target instanceof Element && e.target.closest("button,summary"))) {
        e.preventDefault(); if (!e.repeat) toggle();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault(); seek(tick + (e.key === "ArrowLeft" ? -5 : 5) * replay.hz);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active, seek, toggle, tick, replay.hz]);

  const tabs = [["battles", uiText(locale, "battles")], ["roster", uiText(locale, "roster")], ["coach", uiText(locale, "aiCoach")]] as const;
  return <>
    <div className="viewer-layout" data-wide={wide}>
      <div className="replay-board">
        <div className="team-strip">
          {replay.labels.map((label, team) => {
            const teamPlayers = players.filter(p => p.team === team);
            const members = teamPlayers.map(p => p.pid);
            const armies = members.map(pid => frame.players.get(pid)!);
            const forces = teamForces(armies);
            const workers = armies.reduce((n, a) => n + a.worker, 0);
            const buildings = armies.reduce((n, a) => n + a.building, 0);
            const building = armies.reduce((n, a) => n + a.constructing, 0);
            const balance = teamBalance(frame, members);
            return <div key={team} className="team-score" style={{ borderColor: teamColor(team) }}>
              <div className="team-overview">
                <div className="team-identity">
                  <strong title={label} style={{ color: teamColor(team) }}>{label}</strong>
                  <span className="building-count" title={uiText(locale, "completedStructuresPlusThoseUnderConstruction")}>
                    {uiText(locale, "structures")} <b>{buildings - building}</b>
                    {building > 0 && <span className="under-construction" role="img"
                      aria-label={(uiText(locale, "structuresUnderConstruction")) + building}>
                      <svg aria-hidden="true" viewBox="0 0 16 16"><path d="m3 1 4 1 7 7-3 3-3-3-6 6-2-2 6-6-3-3z" /></svg>
                      +{building}</span>}
                  </span>
                  <span className="object-count" title={uiText(locale, "unitsAndStructuresDestroyedByOpponentsEachCounts")}>
                    <span className="loss-count-long">{uiText(locale, "objectsLost")}</span>
                    <span className="loss-count-short">{uiText(locale, "lost")}</span> <b>{frame.totals[team]}</b>{locale === "ru" && <span className="loss-count-long"> шт.</span>}
                  </span>
                </div>
                <div className="team-economy">
                  <span title={uiText(locale, "mineralsAndIncomePerMinute")}>
                    <i className="mineral-symbol" />{balance.minerals ?? "—"}{balance.mineralRate !== null && <em>+{balance.mineralRate}</em>}
                  </span>
                  <span title={uiText(locale, "gasAndIncomePerMinute")}>
                    <i className="gas-symbol" />{balance.gas ?? "—"}{balance.gasRate !== null && <em>+{balance.gasRate}</em>}
                  </span>
                  <span title={uiText(locale, "supplyLabel")}>{balance.used ?? "—"}/{balance.cap ?? "—"}</span>
                  <Workforce workers={workers} army={forces.army} race={teamPlayers[0]?.race} locale={locale} />
                </div>
                <div className="team-values">
                  <ResourceRow kind="army" value={forces} locale={locale} />
                  <ResourceRow kind="loss" value={resourceLosses([frame.resources[team]])} locale={locale} />
                </div>
                <ArmyIcons types={forces.types} locale={locale} />
              </div>
              {active && <TeamUpgrades items={upgrades[team]} count={upperBound(upgrades[team], tick)}
                multiple={teamPlayers.length > 1} hz={replay.hz} locale={locale} onJump={jumpToUpgrade} />}
            </div>;
          })}
          <button type="button" className="review-button widen-map" onClick={() => setWide(!wide)} aria-pressed={wide}
            aria-label={wide ? (uiText(locale, "showPanel")) : (uiText(locale, "hidePanel"))}>{wide ? "❮" : "❯"}</button>
        </div>
        <ReplayMap replay={replay} positions={positions} playerName={playerName} frame={frame} api={api}
          locale={locale} tick={tick} active={active} zones={zones} jump={jump.number} />
      </div>
      <aside className="replay-inspector" hidden={wide}>
        <div className="replay-tabs" role="group" aria-label={uiText(locale, "matchDetails")}>
          {tabs.map(([id, label]) => <button type="button" key={id} aria-pressed={id === side} data-review={id} onClick={() => setSide(id)}>{label}</button>)}
        </div>
        <div className="review-scroll" hidden={side !== "battles"}>
          <BattleList replay={replay} locale={locale} zones={zones} selected={focused} jump={jump.number} onBattle={go} />
        </div>
        <div className="review-scroll" hidden={side !== "roster"}>
          <Roster replay={replay} locale={locale} frame={frame} tick={tick} visible={side === "roster" && !wide}
            positions={positions} onRefineOrders={onRefineOrders} />
        </div>
        <div className="review-scroll" hidden={side !== "coach"}>
          <CoachPanel api={api} replay={replay} language={language} playerName={playerName} hasPositions={!!positions}
            captureMoment={() => { setPlaying(false); return tick / replay.hz; }}
            active={active && side === "coach" && !wide} onSettings={onSettings} onBattle={go} onTime={seekSeconds} />
        </div>
      </aside>
    </div>
    <Timeline replay={replay} lossCount={frame.totals.reduce((sum, n) => sum + n, 0)}
      resourceTotal={amount(resourceLosses(frame.resources).total, locale)} tick={tick} playing={playing} speed={speed} locale={locale} zones={zones} focused={focused}
      onSeek={seek} onBattle={selectBattle} onToggle={toggle} onSpeed={setSpeed} />
  </>;
}
