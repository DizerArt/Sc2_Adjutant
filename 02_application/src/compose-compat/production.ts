/** Portable production for matches that cannot be simulated locally.
 * Only link commands to observed player-specific outcomes. The command log
 * also contains failed clicks. Never treat every click as a successful order.
 */
import { createRequire } from "node:module";
import { cocoonProducts } from "../shared/sc2-morphs.js";
import type { ProductionOrder } from "../shared/ipc/analysis.js";
import type { PostmatchPlayer, TrackerEvent } from "./postmatch-facts.js";

type Kind = ProductionOrder["kind"];
type Fact = Record<string, unknown>;
type Ability = { product: string | null; kind: Kind; action: string; buildTimeSeconds: number | null };
type Resolve = (build: number, link: number, index: number) => Promise<Ability | null>;
type Command = { tick: number; pid: number; link: number; index: number; x?: number; y?: number };
type Issued = Command & { time: number | null; used: boolean; action: string };
const require = createRequire(import.meta.url);
const code = /^[a-zA-Z0-9_]{1,96}$/;
const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const hz = 22.4;
const MAX_ORDERS = 20_000;
const MAX_COMMANDS = 60_000;

export function productionCommands(setup: readonly TrackerEvent[], players: readonly PostmatchPlayer[]) {
  const owners = new Map<number, number | null>();
  const commands: Command[] = [];
  for (const { payload: p } of setup) {
    if (!p || !valid(p.m_userId) || !valid(p.m_playerId) || !players.some(player => player.pid === p.m_playerId)) continue;
    const old = owners.get(p.m_userId);
    owners.set(p.m_userId, old === undefined || old === p.m_playerId ? p.m_playerId : null);
  }
  // Holding a production key can emit a single SCmdEvent followed by
  // repeat states. Only carry an immediately preceding sequence for that user.
  const previous = new Map<number, { sequence: number; command: Command }>();
  function collect(event: TrackerEvent) {
    if (commands.length >= MAX_COMMANDS || !valid(event.userId)) return;
    const pid = owners.get(event.userId);
    if (!pid) return;
    const sequence = event.payload?.m_sequence;
    const last = previous.get(pid);
    previous.delete(pid);
    if (event.eventType === "NNet.Game.SCommandManagerStateEvent") {
      if (event.payload?.m_state === 1 && last && sequence === last.sequence + 1 &&
        event.gameloop - last.command.tick <= 2 * hz) {
        const command = { ...last.command, tick: event.gameloop };
        commands.push(command);
        previous.set(pid, { sequence, command });
      }
      return;
    }
    const ability = event.payload?.m_abil as Fact | null;
    if (!valid(ability?.m_abilLink) || !valid(ability.m_abilCmdIndex)) return;
    const target = (event.payload?.m_data as Fact | undefined)?.TargetPoint as Fact | undefined;
    const command = {
      tick: event.gameloop, pid, link: ability.m_abilLink, index: ability.m_abilCmdIndex,
      x: valid(target?.x) ? target.x / 4096 : undefined, y: valid(target?.y) ? target.y / 4096 : undefined
    };
    commands.push(command);
    if (valid(sequence)) previous.set(pid, { sequence, command });
  }
  return { commands, collect };
}

const aliases: Record<string, string> = {
  GhostAlternate: "Ghost", GhostNova: "Ghost", Viking: "VikingFighter", Hellbat: "HellionTank", SwarmHost: "SwarmHostMP", Lurker: "LurkerMP",
  ToRavager: "Ravager", ToOverseer: "Overseer", ToBroodLord: "BroodLord",
  CombatShield: "ShieldWall", ConcussiveShells: "PunisherGrenades", WarpGate: "WarpGateResearch",
  Blink: "BlinkTech", MetabolicBoost: "zerglingmovementspeed", AdrenalGlands: "zerglingattackspeed",
  CentrifugalHooks: "CentrificalHooks", InfernalPreIgniter: "HighCapacityBarrels",
  StructureArmor: "TerranBuildingArmor", PneumatizedCarapace: "overlordspeed",
  ResonatingGlaives: "AdeptPiercingAttack", DrillingClaws: "DrillClaws",
  WeaponRefit: "BattlecruiserEnableSpecializations", GraviticBoosters: "ObserverGraviticBooster",
  AnionPulseCrystals: "PhoenixRangeUpgrade",
  CloakingField: "BansheeCloak", BansheeCloakingField: "BansheeCloak",
  MuscularAugments: "EvolveMuscularAugments",
  GroovedSpines: "EvolveGroovedSpines", YamatoCannon: "BattlecruiserEnableSpecializations"
};

function productKey(name: string) {
  const product = Object.hasOwn(aliases, name) ? aliases[name] : name;
  return product.toLowerCase().replace(/^(terran|protoss|zerg)/, "")
    .replace(/armors?/, "armor").replace(/weapons?/, "weapon").replace(/level([123])$/, "$1")
    .replace(/rich/g, "");
}

const structures = new Set(["Lair", "Hive", "GreaterSpire", "OrbitalCommand", "PlanetaryFortress"]);
const workers = new Set(["SCV", "Probe", "Drone"]);

// Some research slots changed after the bundled replay reader's last table.
// Restrict corrections to observed protocol versions. The target upgrade must
// also have completed for this player before we display an estimated order.
const observedBuilds = new Set([95841, 96883, 97364, 97425, 97563, 98310, 98745]);
const researchSlots = new Map([
  ["71/4", "VoidRaySpeedUpgrade"], ["71/5", "TempestGroundAttackUpgrade"],
  ["169/17", "InterferenceMatrix"], ["193/2", "Frenzy"],
  ["237/1", "LiberatorAGRangeUpgrade"], ["237/3", "MedivacCaduceusReactor"],
]);

function revisedResearch(build: number, link: number, index: number) {
  if (!observedBuilds.has(build)) return;
  const lurkerDen = build <= 96883 ? 714 : 715;
  if (link === lurkerDen && index <= 1) return index === 0 ? "DiggingClaws" : "LurkerRange";
  if (link === lurkerDen - 1 && index === 0) return "DarkTemplarBlinkUpgrade";
  return researchSlots.get(link + "/" + index);
}

async function issuedOrders(commands: Command[], build: number, resolve: Resolve) {
  const byProduct = new Map<string, Issued[]>();
  const lookup = new Map<string, Ability | null>();
  for (const command of commands) {
    const id = command.link + "/" + command.index;
    if (!lookup.has(id)) {
      if (lookup.size >= 2048) continue;
      const product = revisedResearch(build, command.link, command.index);
      const spec = product
        ? { product, kind: "upgrade" as const, action: "research", buildTimeSeconds: null }
        : await resolve(build, command.link, command.index);
      lookup.set(id, spec);
    }
    const spec = lookup.get(id);
    if (!spec?.product || !code.test(spec.product)) continue;
    const key = command.pid + "/" + (spec.kind === "upgrade" ? "research/" : "") + productKey(spec.product);
    let list = byProduct.get(key);
    if (!list) byProduct.set(key, list = []);
    list.push({ ...command, time: spec.buildTimeSeconds, action: spec.action, used: false });
  }
  return byProduct;
}

export async function reconstructProduction(
  events: Fact[], commands: Command[], build: number, duration: number,
  creators: ReadonlyMap<number, number>,
  resolve: Resolve = (require("@replaysremastered/sc2readerjs/src/replay/lookups/sc2reader") as { resolveAbilityCommand: Resolve }).resolveAbilityCommand
): Promise<ProductionOrder[]> {
  const issued = await issuedOrders(commands, build, resolve);
  const rows: ProductionOrder[] = [];
  const unfinished = new Map<number, ProductionOrder>();
  const eggs = new Map<number, { tick: number; pid: number }>();
  const hatchlings = new Map<string, ProductionOrder>();
  const lastWorker = new Map<number, number>();
  const cursor = new Map<string, number>();
  function add(pid: number, kind: Kind, name: string, start: number, end: number, queued = false) {
    if (!code.test(name) || start >= end || rows.length >= MAX_ORDERS) return;
    const order: ProductionOrder = { pid, kind, name, start, end, queued, count: 1 };
    rows.push(order);
    return order;
  }
  function take(pid: number, kind: Kind, name: string, until: number, placement?: Fact) {
    const key = pid + "/" + (kind === "upgrade" ? "research/" : "") + productKey(name);
    const list = issued.get(key);
    if (!list) return;
    // Pair each completion with a distinct command, with a bounded lookback for
    // old cancelled orders. A placement must also agree with the site.
    const max = placement ? 45 : kind === "upgrade" ? 280 : 150;
    let first = cursor.get(key) ?? 0;
    while (first < list.length && (list[first].used || until - list[first].tick > max * hz)) first++;
    cursor.set(key, first);
    let chosen: Issued | undefined;
    let score = Infinity;
    for (let i = first; i < list.length && i < first + 128; i++) {
      const cmd = list[i];
      if (cmd.tick > until) break;
      if (cmd.used || ((cmd.action === "warpIn") !== (placement !== undefined && kind === "unit"))) continue;
      const age = until - cmd.tick;
      let penalty = age;
      if (placement) {
        if (typeof placement.x === "number" && typeof placement.y === "number" && cmd.x != null && cmd.y != null &&
          Math.hypot(cmd.x - placement.x, cmd.y - placement.y) > 3) continue;
      } else {
        const nominal = cmd.time ? cmd.time * 16 : 0;
        if (age < Math.max(2 * hz, nominal * 0.42) ||
          (nominal && age > nominal * 3 + hz * 8)) continue;
        // The latest applicable research command avoids matching a prior
        // cancelled attempt. Train times are loose matching hints only.
        if (nominal) penalty = Math.abs(age - nominal);
      }
      if (penalty < score) { score = penalty; chosen = cmd; }
    }
    if (chosen) { chosen.used = true; return chosen.tick; }
  }

  for (const event of events) {
    const { tag, kind, tick, owner_pid: pid, unit: name } = event;
    if (!valid(tick) || tick > duration || event.hallucination) continue;
    if (valid(tag) && ["ready", "death", "retire", "owner", "type"].includes(String(kind))) {
      const open = unfinished.get(tag);
      if (open) {
        open.end = tick;
        unfinished.delete(tag);
      }
    }
    if (!valid(pid) || !pid) continue;
    if (kind === "upgrade") {
      if (typeof event.upgrade !== "string" || !tick) continue;
      const start = take(pid, "upgrade", event.upgrade, tick);
      if (start !== undefined) add(pid, "upgrade", event.upgrade, start, tick);
      continue;
    }
    if (!valid(tag) || typeof name !== "string" || !tick) continue;
    if (kind === "type" && name === "Egg") {
      eggs.set(tag, { tick, pid });
      continue;
    }
    const product = kind === "type" ? cocoonProducts.get(name) : undefined;
    if (product) {
      const row = add(pid, "unit", product, tick, duration + 1);
      if (row) unfinished.set(tag, row);
      continue;
    }
    if (kind === "type" && structures.has(name)) {
      const start = take(pid, "building", name, tick);
      if (start !== undefined) add(pid, "building", name, start, tick);
      continue;
    }
    if (kind !== "spawn") continue;
    if (!event.ready) {
      // SUnitInit/SUnitDone and cancellation/death are present even when
      // the game-event decoder is missing. This also covers Protoss warp-ins.
      const type = event.category === "building" ? "building" : "unit";
      const issuedAt = take(pid, type, name, tick, event);
      if (issuedAt !== undefined) add(pid, type, name, issuedAt, tick, true);
      const row = add(pid, type, name, tick, duration + 1);
      if (row) unfinished.set(tag, row);
      continue;
    }
    if (name === "Larva" || name === "Egg" || event.category === "building") continue;
    const producer = creators.get(tag);
    const egg = producer !== undefined ? eggs.get(producer) : undefined;
    if (egg && egg.pid === pid && egg.tick < tick && tick - egg.tick <= hz * 90) {
      // Both zerglings of a pair reference the same egg and hatch tick.
      const key = producer + "/" + tick + "/" + name;
      const sibling = hatchlings.get(key);
      if (sibling) sibling.count = Math.min(2, sibling.count + 1);
      else {
        const row = add(pid, "unit", name, egg.tick, tick);
        if (row) hatchlings.set(key, row);
      }
      continue;
    }
    const unitName = name === "GhostAlternate" || name === "GhostNova" ? "Ghost" : name;
    const start = take(pid, "unit", unitName, tick);
    const last = producer !== undefined && workers.has(name) ? lastWorker.get(producer) : undefined;
    if (producer !== undefined && workers.has(name)) lastWorker.set(producer, tick);
    if (start === undefined) continue;
    const active = last && last > start && last < tick ? last : start;
    if (start < active) add(pid, "unit", unitName, start, active, true);
    add(pid, "unit", unitName, active, tick);
  }
  return rows.filter(row => row.start < row.end).sort((a, b) => a.start - b.start || a.pid - b.pid);
}
