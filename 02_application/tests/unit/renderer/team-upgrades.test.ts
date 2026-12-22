import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { currentResearch, researchByTeam, TeamUpgrades } from "../../../src/renderer/analysis/TeamUpgrades.js";
import { upperBound } from "../../../src/renderer/analysis/replay.js";

const players = [
  { pid: 3, team: 0, name: "Left", color: null },
  { pid: 4, team: 0, name: "Ally", color: null },
  { pid: 8, team: 1, name: "Right", color: null },
];
const upgrade = (owner_pid: number, upgrade: string, tick: number) => ({
  kind: "upgrade" as const, tick, upgrade, owner_pid,
});

describe("Completed research above the map", () => {
  it("uses only real completions, grouped by the owner even when tracker team is missing", () => {
    const [left, right] = researchByTeam([
      upgrade(3, "Stimpack", 0), upgrade(3, "SprayTerran", 100), upgrade(4, "UnknownUpgrade2", 140),
      upgrade(4, "MissionCompleted", 230), upgrade(8, "ProtossShieldsLevel1", 500),
      upgrade(3, "Stimpack", 300), upgrade(3, "Stimpack", 301), upgrade(4, "Stimpack", 300),
      upgrade(9, "BlinkTech", 410), upgrade(8, "WarpGateResearch", 260),
    ], players, 2);
    expect(left.map(e => [e.player, e.tick])).toEqual([["Left", 300], ["Ally", 300]]);
    expect(right.map(e => e.name)).toEqual(["WarpGateResearch", "ProtossShieldsLevel1"]);
    expect(currentResearch(left)).toHaveLength(2);
    expect([299, 300, 301, 0].map(t => upperBound(left, t))).toEqual([0, 2, 2, 0]);
  });

  it("shows each current level once with all completion times and per-player history", () => {
    const [items] = researchByTeam([
      upgrade(3, "TerranInfantryWeaponsLevel1", 1200), upgrade(4, "TerranInfantryWeaponsLevel1", 1300),
      upgrade(3, "TerranInfantryWeaponsLevel2", 2400), upgrade(3, "DrillClaws", 2800),
    ], players, 2);
    const render = (tick: number, ru: boolean) => renderToStaticMarkup(createElement(TeamUpgrades, {
      items, count: upperBound(items, tick), multiple: true, hz: 20, locale: ru ? "ru" : "en", onJump: () => undefined,
    }));
    expect(render(0, true)).toContain("Пока нет");
    expect(render(2399, true)).not.toContain("Атака пехоты +2");
    const full = render(2800, true);
    expect(full).toContain('data-completed="4"');
    expect(full.match(/data-tech=/g)).toHaveLength(3);
    expect(full.match(/data-at=/g)).toHaveLength(4);
    expect(full).toContain("Бур мин");
    expect(full).toContain("Перейти к 2:00 · Left · Атака пехоты +2");
    expect(render(1300, false)).toContain("Jump to 1:05 · Ally · Infantry weapons +1");
  });
});
