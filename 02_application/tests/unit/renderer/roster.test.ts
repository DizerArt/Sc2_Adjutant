import { describe, expect, it } from "vitest";
import builds from "../../../resources/sc2-build-catalog.json" with { type: "json" };
import { addLossCost, armyCatalog, countUnit, emptyCost, newRoster, structureCatalog, teamForces } from "../../../src/renderer/analysis/army.js";
import { productionAt, researchLabel } from "../../../src/renderer/analysis/roster-data.js";
import { decodePositions } from "../../../src/renderer/analysis/positions.js";
import type { Unit } from "../../../src/renderer/analysis/replay.js";
import type { ProductionOrder } from "../../../src/shared/ipc/analysis.js";
import { positionStream } from "./position-fixture.js";

const marine: ProductionOrder = { pid: 1, kind: "unit", name: "Marine", count: 1, queued: false, start: 2, end: 40 };
const worker: Unit = { tick: 1, tag: 9, pid: 1, team: 0, name: "SCV", ready: true, category: "worker", x: 1, y: 2, observed: 1 };
const base = positionStream(9, [1, 0], 100, 81);
function append(rows: unknown) {
  const body = new TextEncoder().encode(JSON.stringify(rows));
  const result = new Uint8Array(base.byteLength + 8 + body.length);
  result.set(new Uint8Array(base));
  result.set(new TextEncoder().encode("ORD1"), base.byteLength);
  new DataView(result.buffer).setUint32(base.byteLength + 4, body.length, true);
  result.set(body, base.byteLength + 8);
  return result.buffer;
}

function force(names: string[], base_build?: number) {
  const result = newRoster(), prices = armyCatalog({ base_build });
  for (const name of names) countUnit(result, { ...worker, name, category: "army" }, prices);
  return result;
}

describe("Ready army supply and replacement cost", () => {
  it("uses each unit's supply even when the headcount and total player supply differ", () => {
    const group = force(["Marine", "Marauder", "Cyclone"]);
    expect(group).toMatchObject({ army: 6, minerals: 300, gas: 125 });
    expect(group.units.size).toBe(3);
    expect(force(["Marine", "Marine", "Marine"]).army).toBe(3);
    expect(force(["Zergling", "Baneling", "ZerglingBurrowed"]))
      .toMatchObject({ army: 1.5, minerals: 100, gas: 25 });
  });
  it("keeps all Overlord and Overseer forms out of the army, with a separate living subtotal", () => {
    const list = ["Overlord", "OverlordTransport", "Overseer", "OverseerSiegeMode"];
    const group = force([...list, "Zergling", "Zergling", "Queen", "Broodling", "Interceptor", "AdeptPhaseShift"]);
    expect(group).toMatchObject({ overlords: 4, army: 3, minerals: 225, gas: 0 });
    for (const name of list) expect(group.units.get(name)).toBe(1);
    expect([...group.types]).toEqual([["Zergling", 2], ["Queen", 1]]);
  });
  it("keeps supply and full morph cost across burrow, siege and other mode changes", () => {
    for (const [a, b] of [["Hellion", "HellionTank"], ["Ghost", "GhostAlternate"], ["VikingFighter", "VikingAssault"],
      ["SiegeTank", "SiegeTankSieged"], ["Liberator", "LiberatorAG"], ["Thor", "ThorAP"],
      ["Observer", "ObserverSiegeMode"], ["WarpPrism", "WarpPrismPhasing"], ["LurkerMP", "LurkerMPBurrowed"],
      ["Ravager", "RavagerBurrowed"], ["SwarmHostMP", "SwarmHostBurrowedMP"]]) {
      const expected = armyCatalog({}).get(a);
      expect(expected, a).toBeDefined();
      expect(armyCatalog({}).get(b), b).toEqual(expected);
    }
    expect(force(["RavagerBurrowed", "LurkerMP", "BroodLord"])).toMatchObject({ army: 10, minerals: 550, gas: 500 });
  });
  it("recognizes the two Ghost supply rules within patch 5.0.16 and never changes other games", () => {
    for (const build of [97364, 97425, 97563, 98745, undefined]) {
      const supply = build === 97364 || build === 97425 ? 9 : 6;
      expect(force(["Ghost", "GhostAlternate", "GhostNova"], build))
        .toMatchObject({ army: supply, minerals: 450, gas: 375 });
    }
  });
  it("includes every buildable ladder combat unit, excluding workers, supply providers and the nuclear missile", () => {
    const skipped = new Set(["SCV", "Probe", "Drone", "MULE", "Nuke", "Overlord", "Overseer", "OverlordTransport"]);
    const costs = armyCatalog({});
    for (const { unit } of Object.values(builds)) {
      for (const name of unit) expect(costs.has(name), name).toBe(!skipped.has(name));
    }
    for (const [name, cost] of costs) {
      expect(cost, name).toHaveLength(3);
      expect(cost[0], name).toBeGreaterThan(0);
      expect(cost.every(n => Number.isFinite(n) && n >= 0), name).toBe(true);
    }
  });
  it("merges allies by type without altering player counts or including pending or copied units", () => {
    const first = force(["Marine", "Marauder", "Cyclone"]);
    const other = force(["Marine", "Overlord", "Larva", "RavagerCocoon", "LurkerMPEgg"]);
    countUnit(other, { ...worker, name: "Phoenix", category: "army", hallucination: true }, armyCatalog({}));
    countUnit(other, { ...worker, name: "Zealot", category: "army", ready: false }, armyCatalog({}));
    const combined = teamForces([first, other]);
    expect(combined).toMatchObject({ army: 7, minerals: 350, gas: 125 });
    expect([...combined.types]).toEqual([["Marine", 2], ["Marauder", 1], ["Cyclone", 1]]);
    expect(first.types.get("Marine")).toBe(1);
    expect(other.morphs.size).toBe(3);
  });
});

describe("Structure and casualty costs", () => {
  it("accounts for changes to Zerg and Terran base costs in 5.0.16 and the hotfix", () => {
    const early = structureCatalog({ base_build: 97425 });
    const late = structureCatalog({ base_build: 97563 });
    const current = structureCatalog({ base_build: 98745 });
    expect(early.get("CommandCenterFlying")).toEqual([400, 0]);
    expect(late.get("CommandCenter")).toEqual([300, 0]);
    expect(late.get("OrbitalCommand")).toEqual([450, 0]);
    expect(late.get("PlanetaryFortress")).toEqual([550, 150]);
    expect(early.get("Hatchery")).toEqual([350, 0]);
    expect(late.get("Hive")).toEqual([700, 250]);
    expect(current.get("Lair")).toEqual([475, 100]);
    expect(current.get("SporeCrawler")).toEqual(current.get("SporeCrawlerUprooted"));
    expect(current.get("FactoryReactor")).toEqual([50, 50]);
    expect(current.get("WarpGate")).toEqual([150, 0]);
  });
  it("does not price unidentifiable eggs or custom assets as known zero-cost losses", () => {
    const cost = emptyCost();
    for (const name of ["Overlord", "Drone", "RavagerCocoon", "Larva", "CreepTumor", "Egg", "CustomUnit"])
      addLossCost(cost, name, structureCatalog({}));
    expect(cost).toEqual({ minerals: 250, gas: 100, unpriced: 2 });
  });
});

describe("Roster at the playhead", () => {
  it("counts parallel orders and waiting orders separately, including on backward seeks", () => {
    const rows = [marine, marine, { ...marine, queued: true, start: 12, end: 60 },
      { ...marine, pid: 2, name: "Zergling", count: 2, start: 35 }];
    const at = (tick: number) => [...productionAt(rows, tick, 100, false).values()].flatMap(list =>
      [...list.values()].map(g => [g.name, g.count, g.queued]));
    expect(at(39)).toEqual([["Marine", 2, false], ["Marine", 1, true], ["Zergling", 2, false]]);
    expect(at(40)).toEqual([["Marine", 1, true]]);
    expect(at(60)).toEqual([]);
    expect(at(2)).toEqual([["Marine", 2, false]]);
    expect(at(1)).toEqual([]);
  });
  it("uses sampled progress when available and preserves legacy coordinate-only caches", () => {
    const rows = [{ ...marine, samples: [2, 0, 12, 100, 24, 400] }];
    expect(decodePositions(base, 100).production).toBeUndefined();
    const cache = decodePositions(append(rows), 100);
    expect(cache.production).toEqual(rows);
    expect(cache.locate(worker, 1)).toMatchObject({ name: "SCV", source: "sc2", x: 0, y: 0 });
    const group = [...productionAt(cache.production!, 18, 100, true).get(1)!.values()][0];
    expect(group.progress).toEqual([0.25]);
    for (const patch of [{ pid: 0 }, { name: "../private" }, { kind: "unknown" }, { end: 82 }, { end: 2 },
    { samples: [1, 100] }, { samples: [5, 10, 5, 20] }, { samples: [10, 1200] }, { count: 999 }, { queued: 1 }]) {
      expect(() => decodePositions(append([{ ...marine, ...patch }]), 100)).toThrow("position_cache");
    }
    expect(() => decodePositions(append(rows).slice(0, -1), 100)).toThrow();
  });
  it("reports buildings under construction separately from ready units even without an order timeline", () => {
    const units: Unit[] = [worker, { ...worker, name: "Marine", category: "army" },
      { ...worker, name: "Phoenix", category: "army", hallucination: true },
      { ...worker, name: "Barracks", category: "building" },
      { ...worker, name: "Factory", category: "building", ready: false },
      { ...worker, name: "Egg" }, { ...worker, name: "Larva" }, { ...worker, name: "BanelingCocoon" }];
    const result = newRoster();
    for (const unit of units) countUnit(result, unit, armyCatalog({}));
    expect([...result.units]).toEqual([["SCV", 1], ["Marine", 1]]);
    expect([...result.structures]).toEqual([["Barracks", 1]]);
    expect(result.army).toBe(1);
    expect(result.worker).toBe(1);
    expect([...result.morphs]).toEqual([["Egg", 1], ["Larva", 1], ["BanelingCocoon", 1]]);
    expect([...result.hallucinations]).toEqual([["Phoenix", 1]]);
    expect([...productionAt([], 2, 100, false, units).get(1)!.values()]).toMatchObject([{ name: "Factory", count: 1 }]);
  });
  it("uses familiar research labels and distinguishes weapon and armor levels", () => {
    expect(researchLabel("Stimpack", "ru")).toBe("Стим");
    expect(researchLabel("ShieldWall", "en")).toBe("Combat Shield");
    expect(researchLabel("TerranVehicleAndShipArmorsLevel3", "ru")).toBe("Броня меха и авиации +3");
    expect(researchLabel("ZergMeleeWeaponsLevel2", "en")).toBe("Melee weapons +2");
    expect(researchLabel("ProtossShieldsLevel1", "ru")).toBe("Щиты +1");
  });
});
