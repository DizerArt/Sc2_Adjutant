import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BattleList } from "../../../src/renderer/analysis/BattleList.js";
import { playerResources } from "../../../src/renderer/analysis/RosterEconomy.js";
import { Workforce } from "../../../src/renderer/analysis/ResourceRow.js";
import { incomeSamples } from "../../../src/renderer/analysis/replay.js";
import { Roster } from "../../../src/renderer/analysis/Roster.js";
import { describe, expect, it } from "vitest";
import type { Change, ReplayData } from "../../../src/shared/ipc/analysis.js";
import { battleLanes, clock, indexReplay, isStale, profilePid, resourceLosses, shownName, teamBalance, unitLabel, workerName, viewport, worldBounds } from "../../../src/renderer/analysis/replay.js";
import { positionStream } from "./position-fixture.js";
import { decodePositions } from "../../../src/renderer/analysis/positions.js";
import { groupUnits } from "../../../src/renderer/analysis/map-painter.js";
import { iconUrl } from "../../../src/renderer/analysis/UnitIcon.js";
import catalog from "../../../resources/sc2-unit-icons.json" with { type: "json" };
import { battleSummary, lossCounts } from "../../../src/renderer/analysis/Timeline.js";

function change(tick: number, patch: Partial<Change> = {}): Change {
  return { tick, kind: "spawn", sequence: tick, owner_pid: 3, team: 0, tag: 8_000_000_001, unit: "SCV",
    x: 10, y: 30, category: "worker", position_tick: 0, ready: true, ...patch };
}
function example(): ReplayData {
  return {
    id: "x", map: "Test", elapsed_gameloops: 22400, game_seconds: 1000,
    players: [{ name: "&lt;clan&gt;<sp/>Player", team: 0, color: null, pid: 3 },
      { name: "Player 2", team: 1, color: null, pid: 6 }],
    teams: [{ label: "A" }, { label: "B" }],
    events: [{ tick: 8400, owner_pid: 3, team: 0, tag: 8_000_000_001, unit: "SCV", killer_pid: 6, x: 20, y: 9 }],
    battles: [{ id: 1, start: 8400, end: 8400, losses: [0], x: 20, y: 9 }],
    resource_timeline: [{ tick: 8401, team: 0, minerals: 50, gas: 0 }],
    economy: [{ tick: 8640, pid: 3, minerals: 144, gas: 116, used: 299008, cap: 380928, workers: 40, mineral_rate: 2127, gas_rate: 313 }],
    map_background: { status: "unavailable" },
    story: {
      deposits: [], bounds: { min_x: 0, max_x: 60, min_y: 1, max_y: 100 },
      events: [change(10), change(602, { kind: "ready", position_tick: 180, x: 12, y: 22 }),
        change(8400, { kind: "death", x: 20, y: 9, position_tick: 8400 }),
        change(8410, { tag: 8_000_000_002, position_tick: 8410 })],
      movement: { status: "available", fresh_ticks: 240,
        samples: [{ tick: 180, sequence: 180, tag: 8_000_000_001, x: 12, y: 22, can_connect: true }] },
      targets: [{ tick: 200, tag: 8_000_000_001, x: 20, y: 12, owner_pid: 6 },
        { tick: 400, tag: 8_000_000_001, x: 18.5, y: 20.25, owner_pid: 3 },
        { tick: 8500, tag: 8_000_000_001, x: 0, y: 0, owner_pid: 3 }],
    },
  };
}

describe("community unit labels", () => {
  it("uses short Russian terms across factions and preserves distinct modes", () => {
    for (const id of Object.keys({...catalog.versus, ...catalog.other})) {
      expect(unitLabel(id, "ru"), id).toMatch(/[А-Яа-яЁё]/);
    }
    expect(unitLabel("Marine", "ru")).toBe("марик");
    expect(unitLabel("Zergling", "ru")).toBe("линг");
    expect(unitLabel("Probe", "ru")).toBe("пробка");
    expect(unitLabel("Marine")).toBe("Marine");
    expect(unitLabel("SiegeTank", "ru")).not.toBe(unitLabel("SiegeTankSieged", "ru"));
    expect(unitLabel("UnlistedModUnit", "ru")).toBe("Unlisted Mod Unit");
  });
});

describe("Replay scoreboard and fight reports", () => {
  it.each([
    ["Terran", "SCV", "Marine"], ["Zerg", "Drone", "Zergling"], ["Protoss", "Probe", "Zealot"],
  ])("separates %s workers and army supply with race portraits", (race, worker, basic) => {
    const html = renderToStaticMarkup(createElement(Workforce, { race, workers: 52, army: 49.5, locale: "en" }));
    expect(html).toContain('data-unit="' + worker + '"');
    expect(html).toContain('data-unit="' + basic + '"');
    expect(html).toContain("Army supply 49.5");
    expect(html.replace(/<[^>]*>/g, "")).toBe("52/49.5");
    expect(html.match(/class="unit-icon"/g)).toHaveLength(2);
  });

  it("integrates completed intervals, handles duplicates and preserves missing income", () => {
    const base = { ...example().economy[0], tick: 0, mineral_rate: 1200, gas_rate: 0 };
    const samples = incomeSamples([base, { ...base, tick: 600 }, { ...base, tick: 900, mineral_rate: 600, gas_rate: 300 },
      { ...base, tick: 900, gas_rate: null }, { ...base, tick: 1200, gas_rate: null }, { ...base, tick: 1800 }], 20);
    expect(samples.map(s => [s.collected.minerals, s.collected.gas])).toEqual([
      [0, 0], [600, 0], [750, 75], [750, 75], [1050, null], [1650, null],
    ]);
  });

  it("shows individual bank, loss and collection samples without borrowing another member's totals", () => {
    const data = example();
    const [player] = data.players;
    const solo = indexReplay(data);
    expect(playerResources(solo.frame(8640), player, true).lost).toMatchObject({ minerals: 50, gas: 0 });
    data.players.push({ ...player, name: "Ally", pid: 13 });
    data.economy[0] = { ...data.economy[0], lost_minerals: 25, lost_gas: 75 };
    data.economy.push({ ...data.economy[0], pid: 13, lost_minerals: 75, lost_gas: 150 });
    const replay = indexReplay(data);
    const after = replay.frame(8640);
    expect(playerResources(after, player, false)).toMatchObject({
      units: 1, structures: 0, lost: { minerals: 25, gas: 75 }, bank: { minerals: 144, gas: 116 },
    });
    expect(playerResources(after, data.players[2], false).lost).toEqual({ minerals: 75, gas: 150 });
    expect(playerResources(replay.frame(8600), player, false).lost).toEqual({ minerals: null, gas: null });
    expect(playerResources(replay.frame(8300), player, false)).toMatchObject({
      units: 0, collected: { minerals: null, gas: null }, bank: { minerals: null, gas: null },
    });
  });

  it("prices only completed structures and follows morphs without counting the previous form twice", () => {
    const data = example();
    const cc = { tag: 999, unit: "CommandCenter", category: "building" as const };
    data.story.events.push(change(5, { ...cc, ready: false }), change(111, { ...cc, kind: "ready" }),
      change(300, { ...cc, kind: "type", unit: "OrbitalCommand" }), change(601, { ...cc, kind: "type", unit: "OrbitalCommandFlying" }));
    const replay = indexReplay(data);
    const at = (t: number) => replay.frame(t).players.get(3)!;
    expect(at(7)).toMatchObject({ building: 1, constructing: 1, structureCost: { minerals: 0, gas: 0 } });
    expect(at(111)).toMatchObject({ building: 1, constructing: 0, structureCost: { minerals: 400 } });
    expect(at(601)).toMatchObject({ building: 1, constructing: 0, structureCost: { minerals: 550, gas: 0 } });
    expect(at(110).structures.size).toBe(0);
  });

  it("keeps all concurrent zones distinct and their own structure, worker and army costs separate", () => {
    const data = example();
    const scv = data.events[0];
    data.events.push(
      { ...scv, tick: 8401, tag: 2, unit: "BarracksFlying" },
      { ...scv, tick: 8402, tag: 3, unit: "Zergling", team: 1, owner_pid: 6 },
      { ...scv, tick: 8402, tag: 4, unit: "SiegeTankSieged" },
      { ...scv, tick: 8403, tag: 5, unit: "OrbitalCommand" },
    );
    const base = data.battles[0];
    const a = { ...base, end: 8403, losses: [0, 4] };
    const b = { ...base, id: 2, start: 8401, end: 8402, losses: [1, 2] };
    const c = { ...base, id: 3, start: 8402, end: 8402, losses: [3] };
    data.battles = [a, b, c];
    const replay = indexReplay(data);
    const { zones, reports } = replay;
    expect(zones.at(8401)).toEqual([a, b]);
    expect(new Set(zones.at(8402).map(zone => zones.color.get(zone))).size).toBe(3);
    expect(zones.at(8403)).toEqual([a, c]);
    expect(zones.at(8700)).toEqual([]);
    expect(zones.at(8402)).toEqual([a, b, c]);
    expect(reports.get(a)).toMatchObject({ units: 1, structures: 1, cost: { minerals: 600, gas: 0 } });
    expect(reports.get(b)).toMatchObject({ units: 1, structures: 1, cost: { minerals: 175, gas: 0 } });
    expect(reports.get(c)).toMatchObject({ units: 1, structures: 0, cost: { minerals: 150, gas: 125 } });
    expect(battleSummary(replay, b, "en")).toContain("Units lost 1 · Structures lost 1");
    expect(battleSummary(replay, b, "ru")).toContain("Минералы 175 · Газ 0 · Σ ≈ 175");
    expect(reports.get(b)!.sides[0].structures.get("BarracksFlying")).toBe(1);
    expect(reports.get(b)!.sides[1].units.get("Zergling")).toBe(1);
    expect(replay.frame(8402).casualties.get(3)).toMatchObject({ units: 2, structures: 1, structureCost: { minerals: 150 } });
    expect(replay.frame(8401).casualties.get(3)).toMatchObject({ units: 1, structures: 1, unitCost: { minerals: 50 } });
    const markup = renderToStaticMarkup(createElement(BattleList, {
      replay, locale: "en", zones: zones.at(8402), selected: b, jump: 0, onBattle: () => {},
    }));
    expect(markup.match(/data-active="true"/g)).toHaveLength(3);
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(2); // All filter and one expanded card
    expect(markup).toContain("Barracks Flying ×1");
    expect(markup).toContain("Zergling ×1");
    expect(markup).toContain('data-total="175"');
  });
});

describe("analysis playback", () => {
  it("picks a unique profile with clan tags and BattleTag suffixes, never an ambiguous alias", () => {
    const { players } = example();
    expect(profilePid(players, "  PLAYER#8421 ")).toBe(3);
    expect(profilePid(players, "<Tag> Player 2")).toBe(6);
    expect(profilePid(players)).toBeUndefined();
    expect(profilePid([...players, { name: "Player", pid: 7 }], "player")).toBeUndefined();
  });
  it("keeps unit modes distinct and turns tracker ids into readable names", () => {
    expect(unitLabel("SCV")).toBe("SCV");
    expect(unitLabel("SiegeTank")).toBe("Siege Tank");
    expect(unitLabel("SiegeTankSieged")).toBe("Siege Tank (sieged)");
    expect(unitLabel("VikingAssault")).not.toBe(unitLabel("VikingFighter"));
    expect(unitLabel("LurkerMPBurrowed")).toBe("Lurker Burrowed");
    expect(unitLabel("SwarmHostBurrowedMP")).toBe("Swarm Host Burrowed");
    expect(unitLabel("HellionTank")).toBe("Hellbat");
  });
  it("uses the last known point in either seek direction without leaking future detections", () => {
    const replay = indexReplay(example());
    expect(replay.frame(0).units).toEqual([]);
    expect(replay.frame(12).units[0]).toMatchObject({ x: 10.5, y: 30.5 });
    expect(replay.frame(605).units[0]).toMatchObject({ x: 18.5, y: 20.25, observed: 400 });
    expect(replay.frame(201).units[0]).toMatchObject({ x: 12.5, observed: 180 });
    expect(isStale(replay.frame(644).units[0], 644, 240)).toBe(true);
    expect(isStale(replay.frame(640).units[0], 640, 240)).toBe(false);
    expect(replay.frame(8400).units).toEqual([]);
    expect(replay.frame(8510).units[0]).toMatchObject({ x: 10.5, tag: 8_000_000_002 });
    expect(replay.frame(8400).losses).toHaveLength(1);
    expect(replay.frame(9000).losses).toHaveLength(0);
    expect(replay.frame(8399).totals).toEqual([0, 0]);
    expect(replay.frame(22400).totals).toEqual([1, 0]);
    expect(replay.frame(22400).resources[0]?.minerals).toBe(50);
    expect(replay.frame(8399).resources[0]).toBeUndefined();
    expect(replay.labels).toEqual(["Player", "Player 2"]);
    expect(lossCounts(replay, replay.data.battles[0])).toEqual([1, 0]);
  });
  it("handles morphs, ownership changes, construction and loss of control", () => {
    const facts = example();
    facts.story.events = [change(0, { ready: false }), change(1, { kind: "ready" }),
      change(2, { kind: "type", unit: "Marine", category: "army" }),
      change(3, { kind: "owner", team: 1, owner_pid: 6 }),
      change(4, { kind: "owner", team: null, owner_pid: 0 })];
    const replay = indexReplay(facts);
    expect(replay.frame(0).units[0].ready).toBe(false);
    expect(replay.frame(1).units[0].ready).toBe(true);
    expect(replay.frame(2).players.get(3)?.army).toBe(1);
    expect(replay.frame(3).players.get(6)?.worker).toBe(1);
    expect(replay.frame(4).units).toEqual([]);
    expect(replay.frame(800).units).toEqual([]);
  });
  it("keeps supply, balances and cumulative losses independent, marking incomplete team samples unknown", () => {
    const replay = indexReplay(example());
    const time = Math.round(replay.hz * 392);
    expect(clock(time / replay.hz)).toBe("6:32");
    expect(teamBalance(replay.frame(time), [3])).toEqual({ minerals: 144, gas: 116, mineralRate: 2127, gasRate: 313, used: 73, cap: 93 });
    expect(teamBalance(replay.frame(time), [3,6]).minerals).toBeNull();
    expect(teamBalance(replay.frame(8639), [3]).minerals).toBeNull();
  });
  it("limits available supply per player without clamping used supply or the entire team", () => {
    const frame = indexReplay(example()).frame(0);
    const economy = new Map([
      [3, { tick: 0, pid: 3, cap: 212 * 4096, used: 201 * 4096 }],
      [6, { tick: 0, pid: 6, cap: 204 * 4096, used: 149.5 * 4096 }]
    ]);
    const sample = { ...frame, economy } as typeof frame;
    expect(teamBalance(sample, [3])).toMatchObject({ used: 201, cap: 200 });
    expect(teamBalance(sample, [3, 6])).toMatchObject({ used: 350.5, cap: 400 });
  });
  it("uses only the latest per-team cumulative loss snapshot and avoids partial totals", () => {
    const data = example();
    data.resource_timeline.push(
      { tick: 8401, team: 1, minerals: 0, gas: 0 },
      { tick: 8500, team: 0, minerals: 13_230, gas: 1_975 },
      { tick: 8500, team: 1, minerals: 12_294, gas: 2_511 },
      { tick: 8600, team: 1, minerals: 13_000, gas: null },
    );
    const replay = indexReplay(data);
    expect(resourceLosses(replay.frame(8600).resources)).toEqual({ minerals: 26_230, gas: null, total: null });
    expect(resourceLosses(replay.frame(8500).resources)).toEqual({ minerals: 25_524, gas: 4_486, total: 30_010 });
    expect(resourceLosses([replay.frame(8500).resources[0]]).total).toBe(15_205);
    expect(resourceLosses([replay.frame(8500).resources[1]]).total).toBe(14_805);
    expect(resourceLosses(replay.frame(8410).resources)).toEqual({ minerals: 50, gas: 0, total: 50 });
    expect(resourceLosses(replay.frame(100).resources).total).toBeNull();
    expect(resourceLosses([]).total).toBeNull();
  });
  it("resolves real worker and mode icons without accepting paths from replay data", () => {
    const names = ["Terran", "Protoss", "Zerg"].map(workerName);
    expect(names).toEqual(["SCV", "Probe", "Drone"]);
    for (const name of names) {
      expect(iconUrl(name)).toMatch(/\.png|^data:image/);
      expect(iconUrl(name.toLowerCase())).toBe(iconUrl(name));
    }
    expect(iconUrl("../../../SCV")).toBeUndefined();
    expect(iconUrl("https://example.invalid/icon")).toBeUndefined();
    expect(iconUrl("__proto__")).toBeUndefined();
    expect(catalog.versus.SiegeTankSieged).not.toEqual(catalog.versus.SiegeTank);
    expect(catalog.versus.VikingAssault).not.toEqual(catalog.versus.VikingFighter);
    expect(catalog.versus.LiberatorAG).not.toEqual(catalog.versus.Liberator);
    expect(Object.values(catalog.versus).every(v => /^btn-[a-z0-9-]+$/.test(v))).toBe(true);
  });
  it("counts morphs once at the playhead and restores supply and value on a backward seek", () => {
    const data = example();
    const morph = (tick: number, unit: string, kind: Change["kind"] = "type") =>
      change(tick, { tag: 4, kind, unit, category: "army" });
    data.story.events = [
      morph(1, "Larva", "spawn"), morph(2, "Egg"), morph(3, "Roach"),
      morph(4, "RavagerCocoon"), morph(5, "Ravager"), morph(6, "RavagerBurrowed"),
      morph(7, "RavagerBurrowed", "death"),
      change(1, { tag: 5, unit: "Overlord", category: "army" }),
      change(2, { tag: 5, kind: "type", unit: "OverlordCocoon", category: "unknown" }),
      change(3, { tag: 5, kind: "type", unit: "Overseer", category: "army" }),
    ];
    const replay = indexReplay(data);
    const count = (tick: number) => replay.frame(tick).players.get(3)!;
    expect(count(1).overlords).toBe(1);
    expect(count(2).overlords).toBe(0);
    expect([...count(2).morphs.keys()]).toEqual(["Egg", "OverlordCocoon"]);
    expect(count(3)).toMatchObject({ overlords: 1, army: 2, minerals: 75, gas: 25 });
    expect(replay.frame(4).units.map(u => u.category)).toEqual(["other", "other"]);
    expect(count(4)).toMatchObject({ army: 0, minerals: 0, gas: 0 });
    for (const tick of [5, 6]) expect(count(tick)).toMatchObject({ army: 3, minerals: 100, gas: 100 });
    expect(count(7).army).toBe(0);
    expect(count(3).army).toBe(2);
    expect(count(2).units.size).toBe(0);
  });

  it("shows headcounts, separate ov and temporary groups, with tooltip-only research and weighted Army", () => {
    const data = example();
    data.story.events = ["Marine", "Marauder", "Cyclone", "Overlord", "Overseer", "Larva", "Egg", "RavagerCocoon", "Phoenix"]
      .map((unit, tag) => change(1, { unit, tag: tag + 1, category: "army", hallucination: unit === "Phoenix" }));
    const order = { pid: 3, start: 5, end: 15, count: 1, kind: "upgrade" as const, queued: false };
    data.story.production = [{ ...order, name: "TerranVehicleWeaponsLevel2" },
      { ...order, name: "HighCapacityBarrels", queued: true }];
    const replay = indexReplay(data);
    const markup = (ru: boolean) => renderToStaticMarkup(createElement(Roster, {
      replay, frame: replay.frame(10), locale: ru ? "ru" : "en", tick: 10, visible: true,
    }));
    const html = markup(false);
    expect(html).toContain('title="Vehicle weapons +2 · In progress · ≈ 50%"');
    expect(html).toContain('title="Infernal Pre-Igniter · Queued"');
    expect(html.replace(/<[^>]*>/g, "")).not.toMatch(/Vehicle weapons|Infernal Pre-Igniter/);
    expect(html).toContain("<b>+2</b>");
    expect(html).toContain('class="order-bars"');
    expect(html).toMatch(/3<span class="ov-count"[^>]*> \+2 \(ov\)<\/span>/);
    expect(html).toContain('data-group="morphs"');
    expect(html.match(/data-into="Ravager"/g)).toHaveLength(1);
    expect(html).toContain('title="Cocoon · Ravager ×1"');
    expect(html).toContain('title="Hallucination · Phoenix ×1"');
    expect(html).toContain('data-supply="6"');
    expect(html).toContain("Army cost");
    expect(html).toContain("Structure cost");
    expect(html).toContain('data-economy="collected"');
    expect(html).toContain('data-economy="lost"');
    expect(html).toContain('data-economy="bank"');
    expect(html).not.toMatch(/Army <b>|Income per minute|class="army-supply"/);
    expect(html).toContain('data-minerals="300" data-gas="125" data-total="425"');
    expect(markup(true)).toContain('title="Атака меха +2 · В работе · ≈ 50%"');
  });

  it("keeps a hallucination separate even when it overlaps a real Phoenix", () => {
    const data = example();
    const real = change(1, {tag:4, unit:"Phoenix", category:"army"});
    const illusion = { ...real, tag:3, hallucination:true };
    data.story.events = [real, illusion, { ...illusion, kind:"death", tick:16 }];
    data.story.movement.samples = [{tick:4, sequence:4, tag:3, x:10, y:30, can_connect:true}];
    const replay = indexReplay(data);
    const frame = replay.frame(5);
    expect(frame.units.map(u=>u.hallucination)).toEqual([undefined,true]);
    expect(frame.players.get(3)?.army).toBe(2);
    expect(frame.players.get(3)?.hallucinations.get("Phoenix")).toBe(1);
    expect(frame.players.get(3)?.units.get("Phoenix")).toBe(1);
    expect(frame.players.get(3)?.types.get("Phoenix")).toBe(1);
    const params = { replay, frame, tick:5, width:1000, height:800, camera:viewport(replay.bounds, 1000, 800, 1, 0, 0),
      layers:{army:true, building:true, worker:true, other:true, losses:true} };
    expect(groupUnits(params).map(m => m.units.length)).toEqual([1, 1]);
    expect(groupUnits({...params,layers:{...params.layers,other:false}}).map(m=>m.units[0].tag)).toEqual([4]);
    expect(replay.frame(16).units.map(u => u.tag)).toEqual([4]);
    expect(replay.frame(3).units).toHaveLength(2);
  });

  it("separates portraits by unit type, mode, owner and construction even at identical positions", () => {
    const data = example();
    data.story.events = [
      change(1), change(1,{tag:2}), change(1,{tag:3,ready:false}), change(1,{tag:4,team:1,owner_pid:6}),
      change(1,{tag:5,unit:"SiegeTank", category:"army"}), change(1,{tag:6,unit:"SiegeTankSieged",category:"army"}),
      change(1,{tag:7,unit:"InvisibleTargetDummy",category:"unknown"}),
    ];
    const replay = indexReplay(data);
    const frame = replay.frame(2);
    expect(frame.units).toHaveLength(6);
    const camera = viewport(replay.bounds, 1000, 800, 1, 0, 0);
    const params = {replay, frame, tick:2, camera, width:1000, height:800,
      layers:{army:true, building:true, worker:true, other:true, losses:true}};
    const groups = groupUnits(params);
    expect(groups.map(g => g.units.length)).toEqual([2,1,1,1,1]);
    const anchor = camera.project(10.5,30.5);
    expect(groups.every(g => g.x === anchor.x && g.y === anchor.y)).toBe(true);
    expect(groupUnits({...params,layers:{...params.layers,worker:false}}).map(g=>g.units[0].name))
      .toEqual(["SiegeTank","SiegeTankSieged"]);
  });
  it("separates nearby workers at high zoom without moving them off their actual coordinates", () => {
    const data = example();
    data.story.events = [change(0,{ x:30, y:50 }),change(0,{tag:2, x:30.75, y:50.5}),change(0,{tag:3, x:30, y:50})];
    const replay = indexReplay(data);
    const frame = replay.frame(2);
    const at = (zoom:number) => {
      const camera = viewport(replay.bounds, 1000, 800, zoom, 0, 0);
      return {camera, groups: groupUnits({replay, frame, tick:2, camera, width:1000, height:800,
        layers:{army:true, building:true, worker:true, other:true, losses:true}})};
    };
    expect(at(1).groups).toHaveLength(1);
    const { camera, groups } = at(4);
    expect(groups.map(g => g.units.length)).toEqual([2,1]);
    expect(groups[0]).toMatchObject(camera.project(30.5,50.5));
    expect(groups[1]).toMatchObject(camera.project(30.75,50.5));
  });

  it("respects tracker life, mode and owner changes even with dense positions and backward seeks", () => {
    const data = example();
    const tag = 101;
    data.story.events = [change(4,{tag,position_tick:4}),change(8,{tag,kind:"type",unit:"Marine",category:"army"}),
      change(10,{tag,kind:"owner",unit:"Marine",category:"army",team:1,owner_pid:6}),
      change(16,{tag,kind:"death",owner_pid:6})];
    const at = (n:number) => (n * 128) | ((n * 128) << 16);
    const bytes = positionStream(tag,[0,at(6),4,at(6),5,at(6.5),6,at(7),7,at(7.5),
      8,at(8),11,at(8),12,0xffffffff,16,at(11)],22400);
    const positions = decodePositions(bytes,22400);
    const replay = indexReplay(data);
    const frame = (tick:number) => replay.frame(tick,positions);
    expect(frame(3.9).units).toHaveLength(0);
    expect(frame(6.5).units[0]).toMatchObject({name:"SCV",pid:3,x:7.25,source:"sc2"});
    expect(frame(8).units[0]).toMatchObject({name:"Marine",pid:3,x:8});
    expect(frame(10).units[0]).toMatchObject({name:"Marine",pid:6,team:1,x:8});
    expect(frame(12).units[0]).toMatchObject({x:null,y:null});
    expect(frame(12).players.get(6)?.army).toBe(1);
    expect(frame(16).units).toHaveLength(0);
    expect(frame(4).units[0]).toMatchObject({x:6,pid:3,name:"SCV"});
  });

  it("centres quantized cells without shifting depots, exact command snapshots or raw game facts", () => {
    const data = example();
    data.story.events = [change(0),change(0,{tag:2,unit:"SupplyDepot",category:"building"}),
      change(0,{tag:3,unit:"CommandCenter",category:"building"})];
    data.story.targets = [{tick:100,tag:8_000_000_001,owner_pid:3,x:12,y:32}];
    const replay = indexReplay(data);
    expect(replay.frame(0).units.map(({x,y})=>[x,y])).toEqual([[10.5,30.5],[10,30],[10.5,30.5]]);
    expect(replay.frame(100).units[0]).toMatchObject({x:12,y:32,observed:100});
    expect(replay.frame(8400).losses[0]).toMatchObject({x:20.5,y:9.5});
    expect(data.events[0]).toMatchObject({x:20,y:9});
    expect(data.story.events[0]).toMatchObject({x:10,y:30});
  });

  it("uses only short uninterrupted tracker segments in the absence of SC2", () => {
    const data = example();
    data.story.events = [change(0), change(220, {kind:"type",unit:"SCV",position_tick:180,x:12,y:22})];
    data.story.targets = [];
    data.story.movement.samples.push(
      {tick:240,sequence:240,tag:8_000_000_001,x:18,y:23,can_connect:false},
      {tick:280,sequence:280,tag:8_000_000_001,x:21,y:23,can_connect:false});
    const replay = indexReplay(data);
    expect(replay.frame(90).units[0]).toMatchObject({x:11.5,y:26.5,observed:0,source:"estimate"});
    expect(replay.frame(230).units[0]).toMatchObject({x:12.5,y:22.5,observed:180});
    expect(replay.frame(270).units[0]).toMatchObject({x:18.5,y:23.5,observed:240});
  });

  it("keeps map geometry upright and fits the entire terrain without stretching", () => {
    const data = example();
    expect(worldBounds(data).min_x).toBeLessThan(0);
    const bounds = { min_x: 26, max_x: 182, min_y: 24, max_y: 180 };
    data.map_background = { status: "ready", bounds, source_kind: "editor-export", image_sha256: "a".repeat(64) };
    const camera = viewport(worldBounds(data), 955, 460, 1, 0, 0);
    expect(camera.width).toBe(camera.height);
    expect(camera.project(26, 180).y).toBe(8);
    expect(camera.project(26, 24).y).toBe(452);
    expect(camera.project(104, 100).x).toBeCloseTo(477.5);
    expect(camera.project(26, 180).x).toBeGreaterThan(0);
    expect(camera.project(26, 180).x).toEqual(camera.project(26, 24).x);
    expect(camera.project(182, 180).y).toEqual(camera.project(26, 180).y);
  });
  it("keeps every overlapping and end-of-game engagement selectable", () => {
    const battle = example().battles[0];
    const { marks, lanes } = battleLanes([battle, { ...battle, id: 2 }, { ...battle, id: 3, start: 22400, end: 22400 }], 22400, 640);
    expect(lanes).toBe(2);
    expect(marks.map(mark => mark.lane)).toEqual([0,1,0]);
    expect(marks.every(mark => mark.left >= 0 && mark.width * 640 >= 14 && mark.left + mark.width <= 1)).toBe(true);
    expect(shownName("&lt;clan&gt;<sp/>Player")).toBe("Player");
    expect(clock(1242.545)).toBe("20:43");
  });
});
