import { describe, expect, it } from "vitest";
import { targetSamples, type TrackerEvent } from "../../../src/compose-compat/postmatch-facts.js";
import { productionCommands, reconstructProduction } from "../../../src/compose-compat/production.js";

const owner = { pid: 7, name: "Player", team: 0, color: null };
const setup = (user: number, pid = 7): TrackerEvent => ({
  eventType: "NNet.Replay.Tracker.SPlayerSetupEvent", gameloop: 0, payload: { m_playerId: pid, m_userId: user }
});
const command = (tick: number, sequence: number, link = 161, user = 3): TrackerEvent => ({
  userId: user, eventType: "NNet.Game.SCmdEvent", gameloop: tick,
  payload: { m_abil: { m_abilLink: link, m_abilCmdIndex: 0 }, m_sequence: sequence }
});
const repeat = (tick: number, sequence: number) => ({
  userId: 3, eventType: "NNet.Game.SCommandManagerStateEvent", gameloop: tick,
  payload: { m_state: 1, m_sequence: sequence }
});
const spawn = { kind: "spawn", tag: 12, unit: "Marine", category: "army", owner_pid: 7, ready: true, tick: 410 };

describe("Production from the portable replay", () => {
  it("uses explicit tracker IDs, accepts only consecutive repeats and requires actual trained units", async () => {
    const source = productionCommands([setup(3), setup(0, 4)], [owner]);
    const events = [command(10, 4), command(12, 1, 161, 0), repeat(14, 5), repeat(15, 9), repeat(17, 10),
    command(18, 11), repeat(120, 12)];
    expect(targetSamples(events, 1000, [owner], source.collect)).toEqual([]);
    expect(source.commands.map(c => [c.pid, c.tick])).toEqual([[7, 10], [7, 14], [7, 18]]);
    const rows = await reconstructProduction([
      spawn, { ...spawn, tag: 13, tick: 414 }, { ...spawn, tag: 14, tick: 418, hallucination: true }
    ], source.commands, 98745, 1000, new Map());
    expect(rows.map(o => [o.name, o.pid, o.start, o.end])).toEqual([["Marine", 7, 10, 410], ["Marine", 7, 14, 414]]);
  });
  it("does not map an observer or ambiguous user onto the first player", () => {
    const commands = productionCommands([setup(3), setup(3, 5)], [owner, { ...owner, pid: 5 }]);
    commands.collect(command(10, 1));
    commands.collect(command(15, 2, 161, 9));
    expect(commands.commands).toEqual([]);
  });
  it("keeps a second SCV queued until the first is ready and separates an off-race upgrade", async () => {
    const source = productionCommands([setup(3)], [owner]);
    for (const e of [command(10, 1, 157), command(235, 2, 157), command(245, 3, 167)]) source.collect(e);
    const rows = await reconstructProduction([
      { ...spawn, unit: "SCV", tick: 282 }, { ...spawn, tag: 13, unit: "SCV", tick: 554 },
      { kind: "upgrade", tick: 559, owner_pid: 4, upgrade: "Stimpack" },
      { kind: "upgrade", tick: 2500, owner_pid: 7, upgrade: "Stimpack" }
    ], source.commands, 98745, 2800, new Map([[12, 100], [13, 100]]));
    expect(rows.map(o => [o.name, o.queued, o.start, o.end])).toEqual([
      ["SCV", false, 10, 282], ["SCV", true, 235, 282], ["Stimpack", false, 245, 2500], ["SCV", false, 282, 554]
    ]);
  });
  it("matches the research alias and does not apply the placement of a warp-in to a gateway train", async () => {
    const commands = [
      { tick: 100, pid: 7, link: 167, index: 2 }, { tick: 120, pid: 7, link: 174, index: 1 },
      { tick: 520, pid: 7, link: 216, index: 1 }
    ];
    const rows = await reconstructProduction([
      { ...spawn, unit: "Stalker", tick: 520, ready: false }, { ...spawn, unit: "Stalker", kind: "ready", tick: 607 },
      { ...spawn, unit: "Stalker", tag: 68, tick: 710 },
      { kind: "upgrade", tick: 1099, owner_pid: 7, upgrade: "PunisherGrenades" }
    ], commands, 98745, 2500, new Map());
    expect(rows.map(o => [o.kind, o.name, o.start, o.end])).toEqual([
      ["upgrade", "PunisherGrenades", 100, 1099], ["unit", "Stalker", 120, 710], ["unit", "Stalker", 520, 607]
    ]);
  });
  it("matches changed research slots only on verified builds and only for completed upgrades", async () => {
    const commands = [
      { tick: 100, pid: 7, link: 237, index: 0 }, { tick: 120, pid: 7, link: 169, index: 17 },
      { tick: 130, pid: 7, link: 193, index: 2 }, { tick: 140, pid: 7, link: 714, index: 1 },
      { tick: 150, pid: 7, link: 714, index: 0 }, { tick: 160, pid: 7, link: 168, index: 4 }
    ];
    const names = ["BattlecruiserEnableSpecializations", "InterferenceMatrix", "Frenzy", "LurkerRange", "DrillClaws"];
    const events = names.map((upgrade, i) => ({ kind: "upgrade", tick: 1400 + i, owner_pid: 7, upgrade }));
    const rows = await reconstructProduction(events, commands, 96883, 1700, new Map());
    expect(rows.map(o => o.name)).toEqual(names);
    const later = [{ tick: 105, pid: 7, link: 715, index: 1 }];
    const missed = async () => null;
    expect(await reconstructProduction(events, later, 98745, 1700, new Map(), missed))
      .toMatchObject([{ name: "LurkerRange", start: 105, end: 1403 }]);
    expect(await reconstructProduction(events, later, 100000, 1700, new Map(), missed)).toEqual([]);
  });
  it("handles cancellation, morphs, a pair per egg and unfinished structures without commands", async () => {
    const building = { ...spawn, category: "building", unit: "Barracks", ready: false };
    const rows = await reconstructProduction([
      { ...building, tick: 20 }, { ...building, tick: 27, kind: "death" },
      { ...spawn, kind: "type", unit: "Egg", tag: 100, tick: 49 },
      { ...spawn, kind: "type", unit: "RavagerCocoon", tag: 82, tick: 59 },
      { ...spawn, kind: "type", unit: "Ravager", tag: 82, tick: 300 },
      { ...spawn, unit: "Zergling", tag: 14, tick: 402 }, { ...spawn, unit: "Zergling", tag: 15, tick: 402 },
      { ...building, tag: 27, tick: 433 }
    ], [], 98745, 500, new Map([[14, 100], [15, 100]]));
    expect(rows.map(o => [o.name, o.start, o.end, o.count])).toEqual([
      ["Barracks", 20, 27, 1], ["Zergling", 49, 402, 2], ["Ravager", 59, 300, 1], ["Barracks", 433, 501, 1]
    ]);
  });
});
