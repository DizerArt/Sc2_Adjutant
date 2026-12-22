import catalog from "../../../resources/sc2-army.json" with { type: "json" };
import { cocoonProducts } from "../../shared/sc2-morphs.js";
import type { Category, ReplayData } from "../../shared/ipc/analysis.js";
import type { Unit } from "./replay.js";

// SC2 UnitTypeData for ladder units, including transformed and burrowed modes.
// Slots are food_required, mineral_cost and vespene_cost for the finished unit.
// For morphs the latter two already include the unit that was consumed.
const current = new Map(Object.entries(catalog.units));
const early5016 = new Map(current);
for (const name of ["Ghost", "GhostAlternate", "GhostNova"]) {
  const [, minerals, gas] = current.get(name)!;
  early5016.set(name, [3, minerals, gas]);
}

export function armyCatalog(data: Pick<ReplayData, "base_build">) {
  // 5.0.16 and 5.0.16b share a patch string but differ in Ghost supply.
  return data.base_build === 97364 || data.base_build === 97425 ? early5016 : current;
}

// Structures and support use [minerals, gas] including the base form of a
// morph (and the consumed Drone). Summoned units cost no mineral/gas outlay.
const structures = new Map(Object.entries(catalog.structures));
const support = new Map(Object.entries(catalog.support));
const patch5016 = new Map(structures);
for (const name of ["Hatchery", "Lair", "Hive"]) {
  const [minerals, gas] = structures.get(name)!;
  patch5016.set(name, [minerals + 25, gas]);
}
const hotfix5016 = new Map(patch5016);
for (const name of ["CommandCenter", "CommandCenterFlying", "OrbitalCommand", "OrbitalCommandFlying"]) {
  hotfix5016.set(name, [structures.get(name)![0] - 100, 0]);
}
// In 5.0.16b the lower CC cost and higher Planetary upgrade cancel out.
export function structureCatalog(data: Pick<ReplayData, "patch" | "base_build">) {
  if (data.base_build === 97563) return hotfix5016;
  return data.patch === "5.0.16" || data.base_build === 97425 || data.base_build === 97364
    ? patch5016 : structures;
}

export type Cost = { minerals: number; gas: number; unpriced: number };
export const emptyCost = (): Cost => ({ minerals: 0, gas: 0, unpriced: 0 });

function addPrice(total: Cost, price: number[] | undefined) {
  if (!price) { total.unpriced++; return; }
  total.minerals += price[0];
  total.gas += price[1];
}

// Use the unit at death, never a delta of the team's sampled loss counters.
// Unknown custom units and generic Eggs have no reliable purchase price.
export function addLossCost(total: Cost, unit: string, buildings: ReadonlyMap<string, number[]>) {
  if (unit.startsWith("Changeling")) return;
  const name = cocoonProducts.get(unit) ?? unit;
  const army = current.get(name);
  if (army) {
    total.minerals += army[1];
    total.gas += army[2];
  } else addPrice(total, buildings.get(name) ?? support.get(name));
}

const overlords = new Set(["Overlord", "OverlordTransport", "Overseer", "OverseerSiegeMode"]);
export const morphContainer = /^(?:Larva|.*Egg|.*Cocoon)$/;

// Apply the same rules to earlier cached analyses. The tracker registry marks
// Overlords, a few cocoons and even some free summons as army.
export function mapCategory(name: string, category: Category, hallucination?: boolean): Category {
  if (hallucination || morphContainer.test(name) || overlords.has(name)) return "other";
  if (current.has(name)) return "army";
  if (structures.has(name)) return "building";
  return category;
}

function emptyForces() {
  return { army: 0, minerals: 0, gas: 0, types: new Map<string, number>() };
}

export function newRoster() {
  return {
    ...emptyForces(),
    worker: 0, building: 0, constructing: 0, overlords: 0, structureCost: emptyCost(),
    units: new Map<string, number>(), structures: new Map<string, number>(),
    morphs: new Map<string, number>(), hallucinations: new Map<string, number>(),
  };
}
export type Roster = ReturnType<typeof newRoster>;

function increment(group: Map<string, number>, name: string, n = 1) {
  group.set(name, (group.get(name) ?? 0) + n);
}

// One pass over living tags feeds the map header, ready tiles and footer.
// Current supply from PlayerStats would also include workers and pending orders.
export function countUnit(player: Roster, unit: Unit, prices: ReadonlyMap<string, number[]>,
  buildingPrices: ReadonlyMap<string, number[]> = structures) {
  const name = unit.name;
  if (unit.hallucination) return increment(player.hallucinations, name);
  if (morphContainer.test(name)) return increment(player.morphs, name);
  if (unit.category === "building") {
    player.building++; // The map also shows structures under construction.
    if (unit.ready) {
      increment(player.structures, name);
      addPrice(player.structureCost, buildingPrices.get(name));
    } else player.constructing++;
    return;
  }
  if (!unit.ready) return;
  increment(player.units, name);
  if (overlords.has(name)) player.overlords++;
  if (unit.category === "worker" && name !== "MULE") player.worker++;
  const cost = prices.get(name);
  if (!cost) return;
  player.army += cost[0];
  player.minerals += cost[1];
  player.gas += cost[2];
  increment(player.types, name);
}

export function teamForces(players: Roster[]) {
  if (players.length === 1) return players[0];
  const result = emptyForces();
  for (const player of players) {
    result.army += player.army;
    result.minerals += player.minerals;
    result.gas += player.gas;
    for (const [name, n] of player.types) increment(result.types, name, n);
  }
  return result;
}
