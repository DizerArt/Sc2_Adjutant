/** Portable tracker facts for the four post-match presentations. No inferred prices or routes. */
import { normalizeRace } from "../domain/value-objects/race.js";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import bundledIcons from "../../resources/postmatch-icons/registry.json" with { type: "json" };
import { productionCommands, reconstructProduction } from "./production.js";
import { primaryMapHash } from "./map-assets.js";
import { MECHANICS_EVENTS, openingMechanics } from "./opening-mechanics.js";

const require = createRequire(import.meta.url);
export const POSTMATCH_PARSER = "compose-postmatch-tracker-v8-analysis";
const MAX_STORY = 60_000, MAX_MOVEMENT = 40_000, MAX_RESOURCES = 20_000, MAX_DEATHS = 25_000;
const TEMPORARY = new Set(["MULE", "KD8Charge", "AutoTurret", "AdeptPhaseShift", "LocustMP", "LocustMPFlying", "Broodling", "BroodlingEscort", "InfestedTerran", "ForceField", "DisruptorPhased"]);
// The bundled unit registry predates some LotV units and mode changes.
const ARMY_MODES = new Set(["VikingFighter", "HellionTank", "ThorAP", "Liberator", "LiberatorAG",
  "Adept", "Disruptor", "Cyclone", "Ravager", "LurkerMP", "LurkerMPBurrowed", "ObserverSiegeMode",
  "OverseerSiegeMode", "WidowMineBurrowed", "SwarmHostBurrowedMP", "SwarmHostMP", "LocustMP",
  "LocustMPFlying", "Broodling", "InfestedTerran", "Interceptor", "GhostAlternate", "GhostNova"]);
const STRUCTURES = new Set(["ShieldBattery", "CreepTumorQueen", "AutoTurret", "RichExtractor", "RichRefinery", "ExtractorRich", "RefineryRich", "AssimilatorRich"]);
const TRACKER_TYPES = ["SPlayerSetupEvent", "SUnitBornEvent", "SUnitInitEvent", "SUnitDoneEvent", "SUnitTypeChangeEvent", "SUnitOwnerChangeEvent", "SUnitDiedEvent", "SUpgradeEvent", "SUnitPositionsEvent", "SPlayerStatsEvent"].map(n => `NNet.Replay.Tracker.${n}`);
const iconRegistry = bundledIcons as {icons:Record<string,unknown>;aliases:Record<string,string>};
export function postmatchIcon(unit:unknown):string|null {if(typeof unit!=="string")return null;const raw=unit.toUpperCase(),key=iconRegistry.aliases[raw]??raw;return Object.hasOwn(iconRegistry.icons,key)?key:null;}
type Json = Record<string, unknown>;
export type TrackerEvent = { readonly userId?: number; readonly eventType: string; readonly gameloop: number; readonly payload?: Json | null };
export type PostmatchPlayer = {
  readonly pid: number; readonly name: string; readonly team: number; readonly color: string | null;
  readonly result?: "win" | "loss"; readonly race?: "Terran" | "Zerg" | "Protoss";
  readonly human?: boolean; readonly region?: "US" | "EU" | "KR" | "CN";
  readonly apm?: number; readonly replay_mmr?: number;
};
type Category = "army" | "worker" | "building" | "other" | "unknown";
type Unit = { tag: number; unit: string; hallucination?: true; owner_pid: number | null; ready: boolean; x: number | null; y: number | null; position_tick: number; position_basis: string; position_epoch: number };
export type FactsInput = { readonly creators?: Map<number, number>; readonly elapsed: number; readonly gameSeconds: number; readonly map: string; readonly players: readonly PostmatchPlayer[]; readonly events: Iterable<TrackerEvent>; readonly id?: string; readonly duration?: number; readonly category?: (unit: string) => Category };
const object = (v: unknown): Json => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const coordinate = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1_000_000 ? v : null;
function text(v: unknown, limit = 128): string { return (Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : typeof v === "string" ? v : "").slice(0, limit); }
function unitType(v: unknown): string { const name = text(v); if (!name) throw Error("Tracker unit type is missing"); return name; }
export function trackerTag(event: Json, prefix = "m_unitTag"): number | null {
  const index = event[`${prefix}Index`], recycle = event[`${prefix}Recycle`];
  if (!integer(index) || !integer(recycle) || recycle >= 262144) return null;
  const tag = index * 262144 + recycle;
  return Number.isSafeInteger(tag) ? tag : null;
}
type LossSnapshot = { tick: number; pid: number; minerals: number | null; gas: number | null };

function resourceStat(raw: Json, resource: "Minerals" | "Vespene", action: "Lost" | "Killed"): number | null {
  let total = 0;
  for (const category of ["Army", "Economy", "Technology"]) {
    const value = raw["m_scoreValue" + resource + action + category];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
    // SC2 can report negative corrections after a cancelled structure. Clamp each
    // category independently, as sc2reader does, without cancelling out army losses.
    total += Math.max(0, value);
  }
  return integer(total) ? total : null;
}

function color(value: unknown): string | null {
  const rgb = object(value), channels = [rgb.m_r, rgb.m_g, rgb.m_b];
  return channels.every(v => integer(v) && v <= 255) ? "#" + channels.map(v => (v as number).toString(16).padStart(2, "0")).join("") : null;
}

function assignedRace(value: unknown): PostmatchPlayer["race"] {
  return value === "Prot" ? "Protoss" : value === "Terr" ? "Terran" : value === "Zerg" ? "Zerg" : undefined;
}

// Older events may contain only the winner's and loser's tracker IDs, or no
// player metadata at all. Verify races using the actual starting unit tags.
// Never infer a seat from a single unit, from color or from serialization order.
function startingRaces(events: Iterable<TrackerEvent>) {
  const layouts = [
    ["Terran", "CommandCenter", "SCV"],
    ["Protoss", "Nexus", "Probe"],
    ["Zerg", "Hatchery", "Drone"]
  ] as const;
  const counts = new Map<number, Map<string, number>>();
  const tags = new Set<number>();
  let seen = 0;
  for (const e of events) {
    if (e.gameloop !== 0 || ++seen > 5000) break;
    if (e.eventType !== TRACKER_TYPES[1] || !e.payload) continue;
    const p = e.payload, pid = p.m_upkeepPlayerId;
    if (!integer(pid) || !pid || p.m_controlPlayerId !== pid) continue;
    const unit = text(p.m_unitTypeName);
    if (!layouts.some(([, base, worker]) => unit === base || unit === worker)) continue;
    const tag = trackerTag(p);
    if (tag == null || tags.has(tag)) return;
    tags.add(tag);
    const roster = counts.get(pid) ?? new Map<string, number>();
    roster.set(unit, (roster.get(unit) ?? 0) + 1);
    counts.set(pid, roster);
  }
  if (counts.size !== 2) return;
  const result = new Map<number, string>();
  for (const [pid, roster] of counts) {
    const side = layouts.find(([, base, worker]) =>
      roster.size === 2 && roster.get(base) === 1 && roster.get(worker) === 12);
    if (!side) return;
    result.set(pid, side[0]);
  }
  return result;
}

// Observers can shift just one slot into the other player's tracker slot.
// Match both sides of the duel independently. A mirror needs explicit results.
function tournamentPair(players: Json[], bySlot: Map<number, Json>, metadata: unknown,
                        initial?: Map<number, string>) {
  const raw = object(metadata).Players;
  if (players.length !== 2 || bySlot.size !== 2 ||
      players[0].m_teamId === players[1].m_teamId || players[0].m_result === players[1].m_result) return;
  if (raw != null && (!Array.isArray(raw) || raw.length !== 2)) return;
  const mapping = new Map<Json, Json>();
  const used = new Set<number>();
  for (const player of players) {
    const result = player.m_result === 1 ? "Win" : player.m_result === 2 ? "Loss" : undefined;
    if (player.m_control !== 2 || !result) return;
    const race = normalizeRace(text(player.m_race, 24));
    let pid: unknown;
    if (Array.isArray(raw)) {
      const match = raw.map(object).filter(row => row.Result === result);
      if (match.length !== 1) return;
      pid = match[0].PlayerID;
      const assigned = match[0].AssignedRace;
      if (assigned == null ? !initial : assignedRace(assigned) !== race) return;
    } else if (initial) {
      const candidates = [...initial].filter(([, startingRace]) => startingRace === race);
      if (candidates.length !== 1) return;
      pid = candidates[0][0];
    }
    if (!integer(pid) || used.has(pid) || (initial && initial.get(pid) !== race)) return;
    const setup = [...bySlot.values()].filter(s => s.m_playerId === pid);
    if (setup.length !== 1) return;
    mapping.set(player, setup[0]);
    used.add(pid);
  }
  return mapping;
}

/** Authoritative tracker PID joined via lobby working-set slots; never assume pid=index+1. */
export function postmatchRoster(details: Json, init: Json, setup: readonly TrackerEvent[], metadata?: unknown,
                                opening?: () => Iterable<TrackerEvent>): PostmatchPlayer[] {
  if (!Array.isArray(details.m_playerList) || details.m_playerList.length > 32) throw Error("Unsupported replay roster");
  const sync = object(init.m_syncLobbyState), lobby = object(sync.m_lobbyState);
  const rawSlots = Array.isArray(lobby.m_slots) ? lobby.m_slots.map(object) : [];
  // A build mismatch can result in a lobby with no working-set identifiers.
  // Never guess a PID by array order. Match explicit tracker slot numbers only.
  const slots = rawSlots.some(slot => integer(slot.m_workingSetSlotId)) ? rawSlots : [];
  const bySlot = new Map<number, Json>();
  for (const event of setup) {
    const p = event.payload ?? {}, slot = p.m_slotId;
    if (!integer(slot) || !integer(p.m_playerId) || p.m_playerId === 0) throw Error("Invalid tracker player setup");
    const old = bySlot.get(slot);
    if (old && (old.m_playerId !== p.m_playerId || old.m_userId !== p.m_userId)) throw Error("Conflicting tracker player setup");
    bySlot.set(slot, p);
  }
  const participants = details.m_playerList.map(object).filter(item => item.m_observe === undefined || item.m_observe === 0);
  const known = new Set(participants.map(item => item.m_workingSetSlotId));
  const invalidSlots = known.size !== participants.length || participants.some(p => !integer(p.m_workingSetSlotId));
  const usableLobby = !invalidSlots && slots.length > 0 && participants.every(p =>
    slots.filter(s => s.m_workingSetSlotId === p.m_workingSetSlotId).length === 1);
  // Only decode the initial frame when an incomplete or undecodable lobby
  // needs corroborating evidence. Regular ladder games use the lobby directly.
  const initial = opening && !usableLobby && participants.length === 2 && bySlot.size === 2
    ? startingRaces(opening()) : undefined;
  const remapped = !usableLobby && (initial || (!slots.length && !invalidSlots))
    ? tournamentPair(participants, bySlot, metadata, initial) : undefined;
  if (invalidSlots && !remapped) throw Error("Duplicate replay player slot");
  const needsRemap = [...known].some(id => !integer(id) || !bySlot.has(id));
  if (initial && needsRemap && !remapped) throw Error("Replay player has no authoritative tracker PID");
  const unmatched = [...bySlot.keys()].filter(slot => !known.has(slot));
  // Lobby observers can leave an active player in working slot 14/15.
  // A single missing pair can be resolved by elimination, never by list order.
  const onlyRemaining = slots.length === 0 && bySlot.size === known.size && unmatched.length === 1
    ? bySlot.get(unmatched[0]) : undefined;
  const players: PostmatchPlayer[] = [];
  for (const item of participants) {
    const working = item.m_workingSetSlotId;
    if ((!integer(working) && !remapped) || !integer(item.m_teamId)) throw Error("Replay player slot/team is missing");
    const matching = slots.map((slot, index) => ({slot, index})).filter(({slot}) => slot.m_workingSetSlotId === working);
    if (slots.length && matching.length !== 1 && !remapped) throw Error("Working-set slot is ambiguous");
    const matched = matching.length === 1 && integer(working) ? matching[0] : undefined;
    const mappedSlot = matched ? matched.index : working;
    const setupPlayer = remapped?.get(item) ?? (integer(mappedSlot) ? bySlot.get(mappedSlot) : undefined) ?? onlyRemaining;
    if (!setupPlayer || !integer(setupPlayer.m_playerId)) throw Error("Replay player has no authoritative tracker PID");
    if (matched && matched.slot.m_userId != null && setupPlayer.m_userId != null && matched.slot.m_userId !== setupPlayer.m_userId) throw Error("Lobby and tracker player identities disagree");
    const name = text(item.m_name).replace(/^.*?<sp\s*\/>/i, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    if (!name) throw Error("Replay player name is missing");
    const race = normalizeRace(text(item.m_race, 24));
    const id = object(item.m_toon).m_region;
    const region = id === 1 ? "US" : id === 2 ? "EU" : id === 3 ? "KR" : id === 5 ? "CN" : undefined;
    players.push({
      ...(region ? { region } : {}),
      ...(item.m_control === 2 || item.m_control === 3 ? { human: item.m_control === 2 } : {}),
      pid: setupPlayer.m_playerId, name, team: item.m_teamId, color: color(item.m_color),
      ...(item.m_result === 1 ? { result: "win" } : item.m_result === 2 ? { result: "loss" } : {}),
      ...(race === "Terran" || race === "Protoss" || race === "Zerg" ? { race } : {}),
    });
  }
  if (!players.length || new Set(players.map(p => p.pid)).size !== players.length) throw Error("Replay analysis requires identified players and teams");
  return players;
}

// Blizzard records the match APM in a separate optional MPQ member. Join by
// tracker PID, including in mirrors. Never guess from player or slot order.
export function withMatchMetrics(players: PostmatchPlayer[], raw: unknown): PostmatchPlayer[] {
  const list = object(raw).Players;
  if (!Array.isArray(list) || list.length > 32) return players;
  const rows = list.map(object);
  return players.map(player => {
    if (player.human === false) return player;
    const matches = rows.filter(p => p.PlayerID === player.pid);
    if (matches.length !== 1) return player;
    const { APM, MMR, AssignedRace, Result } = matches[0];
    const race = assignedRace(AssignedRace);
    if ((race && player.race && race !== player.race) ||
      (player.result && typeof Result === "string" && player.result !== Result.toLowerCase())) return player;
    return {
      ...player,
      ...(race && !player.race ? { race } : {}),
      ...(integer(APM) && APM <= 10000 ? { apm: APM } : {}),
      ...(integer(MMR) && MMR > 0 && MMR <= 10000 ? { replay_mmr: MMR } : {}),
    };
  });
}

/** Pure causal projection, also used with synthetic tracker streams in tests. */
export function buildPostmatchFacts(input: FactsInput): Json {
  const { elapsed, gameSeconds } = input, duration = input.duration ?? 20;
  if (!integer(elapsed) || elapsed === 0 || !Number.isFinite(gameSeconds) || gameSeconds < 0.1) throw Error("Replay analysis requires a supported clock");
  if (!Number.isFinite(duration) || duration < 3 || duration > 120) throw Error("Post-match duration must be 3–120 seconds");
  const teamIds = [...new Set(input.players.map(p => p.team))].sort((a,b) => a-b);
  if (!input.players.length || input.players.length > 32 || new Set(input.players.map(p => p.pid)).size !== input.players.length || input.players.some(p => !integer(p.pid) || p.pid === 0 || p.pid > 32 || !integer(p.team) || !p.name)) throw Error("Replay analysis requires identified players and teams (up to 32 players)");
  const players = input.players.map(p => ({...p, name: text(p.name), team: teamIds.indexOf(p.team), color: typeof p.color === "string" && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : null}));
  const trades = new Map<number, { tick: number; destroyed: number; lost: number }>();
  const palette = new Map(players.map(p => [p.pid,p])), owners = new Map(players.map(p => [p.pid,p.team]));
  const classify = input.category ?? (() => "unknown" as const);
  const units = new Map<number,Unit>(), retired = new Map<number,Unit>(), active = new Map<number,number>(), sampleEpoch = new Map<number,number>();
  const deposits: Json[] = [], economy: Json[] = [];
  const story: Json[] = [], movement: Json[] = [], deaths: Json[] = [], stats: LossSnapshot[] = [], sampled = new Set<number>();
  let sequence = 0, previousTick = -1, movementError: string | null = null, unknownSamples = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const point = (x: number | null,y: number | null) => {if (x !== null && y !== null) { minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y); }};
  // Beacon* are UI commands attached to each player, not physical map units.
  const owned = (unit: Unit) => unit.owner_pid !== null && owners.has(unit.owner_pid) && !unit.unit.startsWith("Beacon");
  const eligible = (unit: Unit) => owned(unit) && !unit.hallucination && !TEMPORARY.has(unit.unit);
  let upgrades = 0;
  const append = (event: Json) => { if (story.length >= MAX_STORY) throw Error("Too many lifecycle events for replay analysis"); story.push(event); };
  for (const event of input.events) {
    if (++sequence > 1_000_000) throw Error("Replay exceeds the tracker event limit");
    const tick = event.gameloop, p = event.payload ?? {}, kind = event.eventType.split(".").at(-1);
    if (!integer(tick) || tick > elapsed || tick < previousTick) throw Error("Tracker event is outside the ordered game timeline"); previousTick=tick;
    const base = {tick,sequence:sequence-1}, tag = trackerTag(p);
    if (kind === "SUnitBornEvent" || kind === "SUnitInitEvent") {
      if (tag === null || !integer(p.m_unitTagIndex)) throw Error("Invalid tracker unit identity");
      const unit: Unit={tag,unit:unitType(p.m_unitTypeName),owner_pid:integer(p.m_upkeepPlayerId)?p.m_upkeepPlayerId:null,ready:kind === "SUnitBornEvent",x:coordinate(p.m_x),y:coordinate(p.m_y),position_tick:tick,position_basis:"birth",position_epoch:0};
      // Tracker uses the normal unit name for Sentry copies. Creation ability
      // identifies the actual tag, even alongside real units of the same type.
      // Keep that tag alive for movement and vision through type/owner changes.
      if (/^Hallucination[A-Za-z0-9_]*$/i.test(text(p.m_creatorAbilityName))) unit.hallucination = true;
      point(unit.x,unit.y);
      if (tick===0 && !owned(unit) && deposits.length<1024 && unit.x!==null && unit.y!==null && /MineralField|VespeneGeyser|SpacePlatformGeyser/.test(unit.unit)) {
        deposits.push({x:unit.x,y:unit.y,kind:unit.unit.includes("Geyser")?"gas":"minerals"});
      }
      const previous = active.get(p.m_unitTagIndex);
      if (previous !== undefined && previous !== tag) {
        const old = units.get(previous);
        if (old) {
          retired.set(previous,old);
          if (owned(old)) append({...base,...old,kind:"retire"});
        }
        units.delete(previous);
      }
      active.set(p.m_unitTagIndex,tag);units.set(tag,unit);sampleEpoch.set(tag,0);
      if (units.size + retired.size > 100_000) throw Error("Too many tracker unit identities");
      if (owned(unit)) {
        const creator = trackerTag(p,"m_creatorUnitTag");
        if (creator !== null) input.creators?.set(tag,creator);
        append({...base,...unit,kind:"spawn"});
      }
    } else if (kind === "SUnitPositionsEvent") {
      let index = p.m_firstUnitIndex; const items = p.m_items;
      if (!integer(index) || !Array.isArray(items) || items.length % 3 || items.length > 120_000) {movementError="Invalid or oversized tracker position samples";continue;}
      for (let offset=0;offset<items.length;offset+=3) {
        const delta=items[offset],x=coordinate(items[offset+1]),y=coordinate(items[offset+2]);
        if (!integer(delta) || x === null || y === null || !Number.isSafeInteger(index+delta)) {movementError="Invalid tracker position samples";break;}
        index+=delta;const identity=active.get(index),unit=identity===undefined?undefined:units.get(identity);if (!unit) continue;
        const gap=tick-unit.position_tick, distance=unit.x===null||unit.y===null?Infinity:Math.hypot(x-unit.x,y-unit.y);
        const sameEpoch=unit.position_epoch===sampleEpoch.get(unit.tag),canConnect=sameEpoch&&gap>0&&gap<=480&&distance<=16;
        if (!canConnect&&sameEpoch) unit.position_epoch++;
        sampleEpoch.set(unit.tag,unit.position_epoch);Object.assign(unit,{x,y,position_tick:tick,position_basis:"tracker_sample"});
        if (!owned(unit)) continue; const category=unit.hallucination ? "other" : classify(unit.unit);if (category==="unknown") unknownSamples++;
        point(x,y);sampled.add(unit.tag);
        if (movement.length>=MAX_MOVEMENT) {movementError="Too many position samples for the battle map";continue;}
        movement.push({...base,sample_index:offset/3,tag:unit.tag,owner_pid:unit.owner_pid,unit:unit.unit,category,...(unit.hallucination ? {hallucination:true} : {}),x,y,position_epoch:unit.position_epoch,gap_ticks:gap,can_connect:canConnect});
      }
    } else if (kind === "SUnitDoneEvent" && tag !== null && units.has(tag)) {
      const unit=units.get(tag)!;if (!unit.ready) {unit.ready=true;if(owned(unit)) append({...base,...unit,kind:"ready"});}
    } else if ((kind === "SUnitTypeChangeEvent" || kind === "SUnitOwnerChangeEvent") && tag !== null && units.has(tag)) {
      const unit=units.get(tag)!,wasOwned=owned(unit),previousOwner=unit.owner_pid;unit.position_epoch++;
      if (kind === "SUnitTypeChangeEvent") unit.unit=unitType(p.m_unitTypeName);else unit.owner_pid=integer(p.m_upkeepPlayerId)?p.m_upkeepPlayerId:null;
      if (wasOwned||owned(unit)) append({...base,...unit,kind:kind === "SUnitTypeChangeEvent"?"type":"owner",previous_owner_pid:previousOwner,eligible:owned(unit)});
    } else if (kind === "SUnitDiedEvent") {
      if (deaths.length >= MAX_DEATHS) throw Error("Too many deaths for replay analysis");
      const unit=tag===null?undefined:units.get(tag),killerPid=integer(p.m_killerPlayerId)?p.m_killerPlayerId:null;
      const enemy=!!unit&&eligible(unit)&&killerPid!==null&&owners.has(killerPid)&&owners.get(unit.owner_pid!)!==owners.get(killerPid);
      let killerTag=trackerTag(p,"m_killerUnitTag"),killer=killerTag===null?undefined:units.get(killerTag)??retired.get(killerTag);
      if (!enemy||!killer||killer.owner_pid!==killerPid||!eligible(killer)) killerTag=null;
      const death={...base,kind:"death",tag,unit:unit?.unit??"Unknown",owner_pid:unit?.owner_pid??null,x:coordinate(p.m_x),y:coordinate(p.m_y),killer_pid:killerPid,killer_tag:killerTag,enemy_kill_candidate:enemy,combat_loss_verified:false};
      deaths.push(death);
      if (!unit||tag===null) continue;
      units.delete(tag);retired.set(tag,unit);if(integer(p.m_unitTagIndex)&&active.get(p.m_unitTagIndex)===tag) active.delete(p.m_unitTagIndex);
      if(owned(unit)) append({...base,...unit,...death,position_tick:tick,position_basis:"death"});
    } else if (kind === "SUpgradeEvent" && integer(p.m_playerId) && owners.has(p.m_playerId)) {
      // Arcade maps can emit tens of thousands of repeated metadata-only
      // upgrades. They do not determine positions, ownership or losses.
      if (++upgrades > 1024) continue;
      append({...base,kind:"upgrade",owner_pid:p.m_playerId,upgrade:unitType(p.m_upgradeTypeName),count:integer(p.m_count)?p.m_count:null});
    } else if (kind === "SPlayerStatsEvent") {
      if(stats.length>=MAX_RESOURCES) throw Error("Too many resource snapshots for replay analysis");
      if (!integer(p.m_playerId)) continue; const raw=object(p.m_stats);
      const minerals = resourceStat(raw, "Minerals", "Lost"), gas = resourceStat(raw, "Vespene", "Lost");
      if (owners.has(p.m_playerId)) {
        const metric = (v: unknown) => integer(v) ? v : null;
        economy.push({
          tick, pid: p.m_playerId, minerals: metric(raw.m_scoreValueMineralsCurrent),
          gas: metric(raw.m_scoreValueVespeneCurrent), mineral_rate: metric(raw.m_scoreValueMineralsCollectionRate),
          gas_rate: metric(raw.m_scoreValueVespeneCollectionRate), workers: metric(raw.m_scoreValueWorkersActiveCount),
          // Preserve each player's losses before forming the team snapshots below.
          lost_minerals: minerals, lost_gas: gas,
          forces_minerals: metric(raw.m_scoreValueMineralsUsedActiveForces),
          forces_gas: metric(raw.m_scoreValueVespeneUsedActiveForces),
          // Tracker supply uses fixed-point values (4096 = 1 supply).
          used: metric(raw.m_scoreValueFoodUsed), cap: metric(raw.m_scoreValueFoodMade),
        });
      }
      const killedM = resourceStat(raw, "Minerals", "Killed"), killedG = resourceStat(raw, "Vespene", "Killed");
      if (owners.has(p.m_playerId) && minerals !== null && gas !== null && killedM !== null && killedG !== null &&
        integer(minerals + gas) && integer(killedM + killedG)) {
        trades.set(p.m_playerId, { tick, destroyed: killedM + killedG, lost: minerals + gas });
      }
      stats.push({tick, pid: p.m_playerId, minerals, gas});
    }
  }
  if (story.length+movement.length>MAX_STORY) movementError="Lifecycle and movement samples exceed the battle map limit";
  const flight=Math.min(4.8,duration*.24),timeline=duration-flight-.5;
  const mapped=(event:Json):Json=>{const owner=palette.get(event.owner_pid as number);return {...event,team:owner?.team??null,owner_name:owner?.name??null,owner_color:owner?.color??null,icon:postmatchIcon(event.unit),at:(event.tick as number)/elapsed*timeline};};
  const mappedStory=story.map(event=>({...mapped(event),category:event.hallucination ? "other" : classify(typeof event.unit==="string"?event.unit:"")}));
  const events=deaths.filter(d=>d.enemy_kill_candidate===true).map((d,index)=>({...mapped(d),id:String(index)}));
  const latest = new Map<number, LossSnapshot>(), resourceTimeline: Json[] = [];
  function teamLoss(team: number, field: "minerals" | "gas"): number | null {
    let total = 0;
    for (const member of players) {
      if (member.team !== team) continue;
      const value = latest.get(member.pid)?.[field];
      if (value == null) return null;
      total += value;
    }
    return integer(total) ? total : null;
  }
  stats.sort((a, b) => a.tick - b.tick || a.pid - b.pid);
  for (const sample of stats) {
    const team = owners.get(sample.pid);
    if (team === undefined) continue;
    latest.set(sample.pid, sample);
    resourceTimeline.push({
      tick: sample.tick, at: sample.tick / elapsed * timeline, team,
      minerals: teamLoss(team, "minerals"), gas: teamLoss(team, "gas"),
    });
  }
  return {id:input.id??createHash("sha256").update(JSON.stringify({elapsed,gameSeconds,players,story:mappedStory,events,resourceTimeline})).digest("hex"),animation:"fountain",duration,flight_seconds:flight,timeline_seconds:timeline,game_seconds:gameSeconds,elapsed_gameloops:elapsed,map:text(input.map,256),players:players.map(p => trades.has(p.pid) ? {...p, trade: trades.get(p.pid)} : p),teams:teamIds.map((_,team)=>({label:players.filter(p=>p.team===team).map(p=>p.name).join(" + ").slice(0,512)})),events,resource_timeline:resourceTimeline,economy,resource_basis:"PlayerStats Lost Army+Economy+Technology, negatives clamped per category; latest snapshot, no interpolation",excluded:deaths.length-events.length,policy:"enemy_kill_candidates_not_verified_combat_losses",map_background:{status:"unavailable",basis:"tracker_events_not_continuous_positions",reason:"Локальная карта недоступна; показана схема"},story:{schema_version:1,tracker_revision:8,deposits,events:mappedStory,bounds:Number.isFinite(minX)?{min_x:minX,max_x:maxX,min_y:minY,max_y:maxY}:null,basis:"tracker_events_not_continuous_positions",movement:{schema_version:1,status:movementError?"unavailable":"available",basis:"SUnitPositionsEvent_approximate_samples_not_continuous_paths",samples:movementError?[]:movement.map(mapped),sampled_units:sampled.size,unknown_samples:unknownSamples,game_clock_hz:22.4,max_connect_ticks:480,fresh_ticks:240,max_connect_distance:16,cargo:"not_observed_by_tracker_no_route_inference",...(movementError?{reason:movementError}:{})}}};
}

type DecodeContext = {header:Json;details:Json;protocol:{decodeReplayInitData(bytes:unknown):Json;iterateGameEvents(bytes:unknown,options:{decode:"full";eventTypes:readonly string[]}):Iterable<TrackerEvent>;iterateTrackerEvents(bytes:unknown,options:{decode:"full";eventTypes:readonly string[]}):Iterable<TrackerEvent>};readFile(name:string):Promise<Buffer>;close():Promise<void>};
// Only a command targeting a specific unit can contain a unit snapshot. A
// move/attack destination on the ground is not an observation of the actor.
const COMMAND_TARGETS = ["NNet.Game.SCmdEvent", "NNet.Game.SCmdUpdateTargetUnitEvent", "NNet.Game.SCommandManagerStateEvent"];
export function targetSamples(events: Iterable<TrackerEvent>, elapsed: number, players: readonly PostmatchPlayer[],
  onCommand?: (event:TrackerEvent) => void): Json[] {
  const samples: Json[] = [];
  const owners = new Set(players.map(p => p.pid));
  let seen = 0;
  let previous: Json | undefined;
  for (const event of events) {
    if (++seen > 1_000_000) break;
    if (!COMMAND_TARGETS.includes(event.eventType) || !integer(event.gameloop) || event.gameloop > elapsed) continue;
    if (event.eventType !== COMMAND_TARGETS[1]) onCommand?.(event);
    if (event.eventType === COMMAND_TARGETS[2]) continue;
    if (samples.length >= 10000) continue;
    const payload = event.payload ?? {};
    const target = object(event.eventType === COMMAND_TARGETS[0] ? object(payload.m_data).TargetUnit : payload.m_target);
    const point = object(target.m_snapshotPoint);
    if (!integer(target.m_tag) || !integer(target.m_snapshotUpkeepPlayerId) || !owners.has(target.m_snapshotUpkeepPlayerId)
        || !integer(point.x) || !integer(point.y) || point.x > 4096*4096 || point.y > 4096*4096) continue;
    const sample = { tick:event.gameloop, tag:target.m_tag, owner_pid:target.m_snapshotUpkeepPlayerId,
      x:point.x/4096, y:point.y/4096 };
    if (previous?.tick === sample.tick && previous.tag === sample.tag && previous.x === sample.x && previous.y === sample.y) continue;
    samples.push(sample);
    previous=sample;
  }
  return samples;
}

export function collectTrackerSetup(events:Iterable<TrackerEvent>):TrackerEvent[] {
  const setup:TrackerEvent[]=[];let rawCount=0;
  for(const event of events) {
    if(++rawCount>1_000_000)throw Error("Replay exceeds the tracker event limit");
    // Selection skips unselected payloads, not the events themselves.
    if(event.eventType!==TRACKER_TYPES[0])continue;
    if(setup.length>=128)throw Error("Too many tracker player setup events");
    setup.push(event);
  }
  return setup;
}

// SC2 must simulate the build and data revision that recorded the game.
// Read this only for an explicit precision request, including older cached games.
export function positionHeader(header: Json) {
  const build = object(header.m_version).m_baseBuild;
  const key = object(header.m_ngdpRootKey).m_data;
  const duration = header.m_elapsedGameLoops;
  if (!integer(build) || build < 1 || build > 9_999_999 || !integer(duration) || !duration
      || !(key instanceof Uint8Array) || key.length !== 16) throw Error("Unsupported replay version");
  return { build, version: Buffer.from(key).toString("hex").toUpperCase(), duration };
}

export async function readPositionHeader(path: string) {
  const {decodeReplay} = require("@replaysremastered/sc2readerjs/src/replay/decode") as {decodeReplay(path: string): Promise<DecodeContext>};
  const replay = await decodeReplay(path);
  try { return positionHeader(replay.header); }
  finally { await replay.close(); }
}

export async function readPostmatchFacts(replayPath: string, duration = 20): Promise<Json> {
  if (!isAbsolute(replayPath)||extname(replayPath).toLowerCase()!==".sc2replay") throw Error("Choose an absolute local .SC2Replay path");
  const before=await lstat(replayPath);
  if (!before.isFile()||before.isSymbolicLink()||before.size<=0||before.size>64*1024*1024) throw Error("Replay exceeds supported size or is not a regular file");
  const {decodeReplay}=require("@replaysremastered/sc2readerjs/src/replay/decode") as {decodeReplay(path:string):Promise<DecodeContext>};
  const ctx=await decodeReplay(replayPath);
  try {
    // Use real elapsed seconds at Faster speed for both ladder and custom
    // missions. Their in-game clocks may be scaled differently.
    if (typeof ctx.header.m_useScaledTime!=="boolean" || ctx.details.m_gameSpeed!==4) throw Error("Replay analysis requires a supported clock at Faster speed");
    const elapsed=ctx.header.m_elapsedGameLoops;
    if(!integer(elapsed)) throw Error("Replay game duration is missing");
    if (!elapsed) throw Error("Replay has zero elapsed game loops");
    const tracker=await ctx.readFile("replay.tracker.events");if(tracker.length>128*1024*1024)throw Error("Tracker stream exceeds supported size");
    let init: Json = {};
    try {
      init=ctx.protocol.decodeReplayInitData(await ctx.readFile("replay.initData"));
    } catch {
      // The versioned tracker and details can be decoded independently. The
      // roster check below still requires an unambiguous setup for each player.
    }
    const setup=collectTrackerSetup(ctx.protocol.iterateTrackerEvents(tracker,{decode:"full",eventTypes:[TRACKER_TYPES[0]]}));
    let matchMetadata: unknown;
    try {
      const metadata = await ctx.readFile("replay.gamemetadata.json");
      if (metadata.length <= 256 * 1024) matchMetadata = JSON.parse(metadata.toString("utf8"));
    } catch {
      // Old or custom games can lack metadata. All normal replay features
      // still work. In particular, missing APM is never replaced with zero.
    }
    const opening = () => ctx.protocol.iterateTrackerEvents(tracker,{decode:"full",eventTypes:[TRACKER_TYPES[1]]});
    const players = withMatchMetrics(postmatchRoster(ctx.details, init, setup, matchMetadata, opening), matchMetadata);
    const raw=JSON.parse(await readFile(require.resolve("@replaysremastered/sc2readerjs/src/data/units/unit_info.json"),"utf8")) as Record<string,Record<string,Json>>;
    const registry=new Map<string,Json>();for(const race of Object.values(raw))for(const [name,flags]of Object.entries(race))registry.set(name.toLowerCase(),flags);
    const category=(unit:string):Category=>{
      if (unit==="MULE") return "worker";
      if (ARMY_MODES.has(unit)) return "army";
      if (STRUCTURES.has(unit)) return "building";
      const flags=registry.get(unit.toLowerCase());
      return flags?flags.is_army===true?"army":flags.is_worker===true?"worker":flags.is_building===true?"building":"other":"unknown";
    };
    const digest=createHash("sha256");for await(const chunk of createReadStream(replayPath))digest.update(chunk);
    const id=createHash("sha256").update(digest.digest("hex")+":"+POSTMATCH_PARSER+":"+duration).digest("hex");
    const creators=new Map<number,number>();
    const result=buildPostmatchFacts({creators,id,elapsed,gameSeconds:elapsed/22.4,map:text(ctx.details.m_title,256),players,category,duration,events:ctx.protocol.iterateTrackerEvents(tracker,{decode:"full",eventTypes:TRACKER_TYPES})});
    result.map_sha256=primaryMapHash(ctx.details);
    const version = object(ctx.header.m_version);
    const components = [version.m_major, version.m_minor, version.m_revision];
    result.patch = components.every(n => integer(n) && n <= 999) ? components.join(".") : null;
    result.base_build = integer(version.m_baseBuild) && version.m_baseBuild > 0 && version.m_baseBuild <= 9_999_999 ? version.m_baseBuild : null;
    result.blizzard_map = ctx.details.m_isBlizzardMap === true;
    result.unscaled = ctx.header.m_useScaledTime === false;
    // Keep the 16 MiB IPC boundary. Dense arcade games do not need thousands
    // of copies of player labels, visual metadata or duplicated death facts.
    const story=object(result.story), movement=object(story.movement);
    if ((story.events as Json[]).length+(movement.samples as Json[]).length>18000) {
      const strip = (row:Json) => {
        for (const key of ["owner_name","owner_color","position_epoch","position_basis","previous_owner_pid"]) delete row[key];
      };
      for (const event of story.events as Json[]) {
        strip(event);
        delete event.icon;
        if (event.kind === "death" || event.kind === "retire") {
          for (const key of Object.keys(event)) if (!["kind","tick","tag","sequence","at"].includes(key)) delete event[key];
        }
      }
      for (const sample of movement.samples as Json[]) strip(sample);
      for (const event of result.events as Json[]) strip(event);
    }
    // Some builds have a compatible tracker but unsupported command protocol.
    // These optional observations must never make the basic replay unreadable.
    const production=productionCommands(setup,players);
    try {
      const commands=await ctx.readFile("replay.game.events");
      if (commands.length<=64*1024*1024) {
        // Keep this pass separate and bounded to 4:00. Camera and control-group
        // payloads aren't needed by the full-length target/production decoder.
        if (players.length === 2 && elapsed >= 5376 && result.blizzard_map && !result.unscaled &&
            typeof result.patch === "string" && /^[345]\./.test(result.patch) && result.patch !== "5.0.16") {
          try {
            const start = startingRaces(opening());
            if (start && players.every(p => p.human && p.race && start.get(p.pid) === p.race)) {
              const estimates = openingMechanics(players, setup,
                ctx.protocol.iterateGameEvents(commands, { decode: "full", eventTypes: MECHANICS_EVENTS }));
              for (const player of result.players as Json[]) {
                const metrics = estimates.get(player.pid as number);
                if (metrics) player.opening_mechanics = metrics;
              }
            }
          } catch { /* Missing opening data must not disable production or map tracking. */ }
        }
        const samples=targetSamples(ctx.protocol.iterateGameEvents(commands,{decode:"full",eventTypes:COMMAND_TARGETS}),elapsed,players,production.collect);
        if (Buffer.byteLength(JSON.stringify(result)) + Buffer.byteLength(JSON.stringify(samples)) < 16*1024*1024 - 1024) {
          object(result.story).targets=samples;
        }
      }
    } catch { /* Replay tracker alone still provides the map and all loss data. */ }
    try {
      const rows = await reconstructProduction(story.events as Json[],production.commands,
        integer(version.m_baseBuild) ? version.m_baseBuild : 0,elapsed,creators);
      if (Buffer.byteLength(JSON.stringify(result)) + Buffer.byteLength(JSON.stringify(rows)) < 16*1024*1024 - 1024) {
        story.production = rows;
      }
    } catch { /* Older builds still have the ordinary tracker and construction events. */ }
    const after=await lstat(replayPath);if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ino!==before.ino)throw Error("Replay changed during post-match analysis");
    if(Buffer.byteLength(JSON.stringify(result))>16*1024*1024)throw Error("Post-match facts exceed 16 MiB");
    return result;
  } finally {await ctx.close();}
}
