import type { Battle, ReplayData } from "../../shared/ipc/analysis.js";
import { addLossCost, emptyCost } from "./army.js";

function sideLosses() {
  return {
    units: new Map<string, number>(), structures: new Map<string, number>(),
    count: { units: 0, structures: 0 }, cost: emptyCost(),
  };
}

function playerLosses() {
  return { units: 0, structures: 0, unitCost: emptyCost(), structureCost: emptyCost() };
}

export type Casualties = ReturnType<typeof playerLosses> & { tick: number };

// The game publishes cumulative losses per player, not per location. Attribute
// each event once, by tracker tag and by the actual membership of its fight.
export function indexLosses(data: ReplayData, buildings: ReadonlyMap<string, number[]>) {
  const structures = new Set(data.story.events
    .filter(e => e.kind === "death" && e.category === "building").map(e => e.tag));
  const history = new Map(data.players.map(p => [p.pid, [] as Casualties[]]));
  const classified = data.events.map(loss => {
    const building = buildings.has(loss.unit) || structures.has(loss.tag);
    const rows = history.get(loss.owner_pid);
    if (rows) {
      const previous = rows.at(-1) ?? playerLosses();
      const entry = { ...previous, tick: loss.tick };
      if (building) {
        entry.structures++;
        entry.structureCost = { ...entry.structureCost };
        addLossCost(entry.structureCost, loss.unit, buildings);
      } else {
        entry.units++;
        entry.unitCost = { ...entry.unitCost };
        addLossCost(entry.unitCost, loss.unit, buildings);
      }
      rows.push(entry);
    }
    return { loss, building };
  });
  const reports = new Map(data.battles.map(battle => {
    const sides = data.teams.map(sideLosses);
    const cost = emptyCost();
    let structures = 0;
    for (const index of battle.losses) {
      const { loss, building } = classified[index];
      const side = sides[loss.team];
      const category = building ? "structures" : "units";
      const types = side[category];
      side.count[category]++;
      if (building) structures++;
      types.set(loss.unit, (types.get(loss.unit) ?? 0) + 1);
      addLossCost(side.cost, loss.unit, buildings);
    }
    for (const side of sides) {
      cost.minerals += side.cost.minerals;
      cost.gas += side.cost.gas;
      cost.unpriced += side.cost.unpriced;
    }
    return [battle, { sides, cost, structures, units: battle.losses.length - structures }];
  }));
  return { history, reports };
}

// Assign colors once per replay. Every simultaneously active interval gets a
// distinct slot, independent of play direction, screen width or selected fight.
const colors = ["#ffcf63", "#59f0dc", "#d4a0ff", "#ff8ab8", "#c5ef74", "#82c5ff", "#ff9b69"];
export function indexZones(battles: Battle[], hz: number) {
  const freeAfter: number[] = [];
  const color = new Map<Battle, string>();
  const ends = new Map<Battle, number>();
  for (const b of battles) {
    // A one-tick loss/contact would otherwise be invisible at playback speed.
    const end = b.start === b.end ? b.start + 4 * hz : b.end;
    let lane = freeAfter.findIndex(last => last < b.start);
    if (lane < 0) lane = freeAfter.length;
    freeAfter[lane] = end;
    color.set(b, colors[lane] ?? "hsl(" + Math.round(lane * 137.508 % 360) + " 92% 73%)");
    ends.set(b, end);
  }
  // Reuse the same array while the cursor is inside the same intervals.
  // This keeps the list of battle cards memoized even during playback.
  let previous: Battle[] = [];
  function at(tick: number) {
    const active = battles.filter(b => b.start <= tick && tick <= ends.get(b)!);
    if (previous.length !== active.length || previous.some((b, i) => b !== active[i])) previous = active;
    return previous;
  }
  return { color, at };
}
