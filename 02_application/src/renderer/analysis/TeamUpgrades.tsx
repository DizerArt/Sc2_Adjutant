import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { memo, useEffect, useId, useRef } from "react";
import type { Change, ReplayPlayer } from "../../shared/ipc/analysis.js";
import { clock, shownName } from "./replay.js";
import { isResearch, researchLabel } from "./roster-data.js";
import { CatalogIcon, ResearchLevel } from "./UnitIcon.js";

type Completion = { pid: number; player: string; name: string; tick: number };
type UpgradeEvent = Pick<Change, "tick" | "kind" | "upgrade" | "owner_pid">;

// Tracker completions are independent of train commands and of the optional
// SC2 simulation. Skip setup flags, sprays, skins and duplicate notifications.
export function researchByTeam(events: readonly UpgradeEvent[], players: readonly ReplayPlayer[], teams: number) {
  const members = new Map(players.map(p => [p.pid, p]));
  const lists = Array.from({ length: teams }, () => [] as Completion[]);
  const seen = new Set<string>();
  for (const e of events) {
    if (e.kind !== "upgrade" || e.tick <= 0 || !e.owner_pid || typeof e.upgrade !== "string" ||
        !isResearch(e.upgrade)) continue;
    const owner = members.get(e.owner_pid);
    const key = e.owner_pid + "/" + e.upgrade.toLowerCase();
    if (!owner || !lists[owner.team] || seen.has(key)) continue;
    seen.add(key);
    lists[owner.team].push({ pid: owner.pid, player: shownName(owner.name), name: e.upgrade, tick: e.tick });
  }
  for (const list of lists) list.sort((a, b) => a.tick - b.tick);
  return lists;
}

// The compact line keeps the newest level per player. The full time list
// always retains every level, including the ones superseded later on.
export function currentResearch(history: readonly Completion[]) {
  const shown = new Map<string, Completion>();
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    const key = row.pid + "/" + row.name.toLowerCase().replace(/level[123]$/, "");
    if (!shown.has(key)) shown.set(key, row);
  }
  return [...shown.values()];
}

type Props = {
  items: readonly Completion[];
  count: number;
  multiple: boolean;
  hz: number;
  locale: AppLanguage;
  onJump: (tick: number) => void;
};

export const TeamUpgrades = memo(function TeamUpgrades({ items, count, multiple, hz, locale, onJump }: Props) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = uiText(locale, "completedUpgrades");
  const history = items.slice(0, count);
  const time = (item: Completion) => clock(item.tick / hz);
  const player = (item: Completion) => multiple ? item.player + " · " : "";
  const key = (item: Completion) => item.pid + "/" + item.name;

  useEffect(() => {
    const align = () => {
      if (panel.current?.matches(":popover-open") && trigger.current) position(trigger.current);
    };
    const strip = trigger.current?.closest(".team-strip");
    window.addEventListener("resize", align);
    strip?.addEventListener("scroll", align);
    return () => {
      window.removeEventListener("resize", align);
      strip?.removeEventListener("scroll", align);
    };
  }, []);

  function position(button: HTMLButtonElement) {
    const rect = button.getBoundingClientRect();
    const box = panel.current;
    if (!box) return;
    box.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 350)) + "px";
    box.style.top = rect.bottom + 5 + "px";
    box.style.maxHeight = Math.max(110, window.innerHeight - rect.bottom - 16) + "px";
  }

  return <div className="team-upgrades" data-completed={count}>
    <button ref={trigger} className="upgrade-trigger" type="button" disabled={!count} popoverTarget={id}
      aria-label={title + " · " + count} aria-haspopup="dialog"
      title={count ? (uiText(locale, "allUpgradesAndCompletionTimes")) : title}
      onClick={event => position(event.currentTarget)}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8L8 3L14 8M2 13L8 8L14 13" /></svg>
      <span className="upgrade-caption">{uiText(locale, "upgrades")}</span>
      <b>{count}</b>
      <span className="upgrade-feed" aria-hidden="true">
        {!count && <span className="upgrade-empty">{uiText(locale, "noneYet")}</span>}
        {currentResearch(history).map(item =>
          <span key={key(item)} className="upgrade-chip" data-tech={item.name} data-owner={item.pid}
            title={player(item) + researchLabel(item.name, locale) + " · " + time(item)}>
            <CatalogIcon name={item.name} />
            <ResearchLevel name={item.name} />
          </span>)}
      </span>
      <svg className="upgrade-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6L8 11L13 6" /></svg>
    </button>
    <div ref={panel} id={id} role="dialog" aria-label={title} className="upgrade-history" popover="auto">
      <header>{title} · {count}</header>
      {history.map(item => <button key={key(item)} type="button" data-at={item.tick}
        aria-label={(uiText(locale, "seekTo")) + time(item) + " · " + player(item) + researchLabel(item.name, locale)}
        onClick={() => { panel.current?.hidePopover(); onJump(item.tick); }}>
        <time>{time(item)}</time>
        <CatalogIcon name={item.name} />
        <span>{multiple && <small>{item.player}</small>}{researchLabel(item.name, locale)}</span>
      </button>)}
    </div>
  </div>;
});
