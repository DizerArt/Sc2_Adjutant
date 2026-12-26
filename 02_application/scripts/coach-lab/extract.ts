import { readFileSync } from "node:fs";
import catalog from "../../resources/sc2-army.json" with { type: "json" };

const workers = { Terran: "SCV", Zerg: "Drone", Protoss: "Probe" };
const bases = { Terran: "CommandCenter", Zerg: "Hatchery", Protoss: "Nexus" };
const hertz = 22.4;
const structures = new Set(Object.keys(catalog.structures));
const units = new Set([...Object.keys(catalog.units), "Overlord", "Overseer", "OverlordTransport", ...Object.values(workers)]);
const morphs = new Set(["Lair", "Hive", "GreaterSpire", "OrbitalCommand", "PlanetaryFortress", "Overseer",
  "OverlordTransport", "Baneling", "Ravager", "LurkerMP", "BroodLord", "Archon"]);
const upgrades = new Set(readFileSync(new URL("../../src-tauri/skills/sc2-replay-coach/upgrades.txt", import.meta.url), "utf8")
  .trim().split(/\s+/).map(key => key.toLowerCase()));

type Player = { pid: number; human?: boolean; name: string; race: keyof typeof workers; team: number;
  result?: string; apm?: number; replay_mmr?: number };
type Site = { tick: number; kind: string; unit: string; tag: number; owner_pid: number; x?: number; y?: number;
  killer_pid?: number; upgrade?: string; ready?: boolean; hallucination?: boolean; category?: string };
type Sample = { tick: number; pid: number; used?: number; cap?: number; workers?: number; minerals?: number;
  gas?: number; mineral_rate?: number; gas_rate?: number; lost_minerals?: number; lost_gas?: number;
  forces_minerals?: number; forces_gas?: number };
type Order = { start: number; end: number; pid: number; kind: string; name: string; queued: boolean; count: number };
export type Facts = {
  elapsed_gameloops: number; game_seconds: number; patch: string; base_build: number; map: string;
  players: Player[]; economy: Sample[]; story: { events: Site[]; production?: Order[] }
};
export type Header = { playedAt?: string | null; gameType?: string | null; replayId: string };

export function eligibility(f: Facts, header: Header): string | null {
  if (!header.playedAt || !Number.isFinite(Date.parse(header.playedAt)) || header.playedAt < "2015-11-10" ||
      !/^(?:3|4|5)\.\d+\.\d+$/.test(f.patch)) return "not-lotv";
  if (f.patch === "5.0.16") return "excluded-patch";
  const [a,b] = f.players;
  if (header.gameType !== "1v1" || f.players.length !== 2 || a.team === b.team || a.pid === b.pid ||
      !f.players.every(p => p.human === true && Object.hasOwn(workers, p.race))) return "unsupported-roster";
  if (![a.result, b.result].includes("win") || ![a.result, b.result].includes("loss")) return "no-result";
  for (const p of f.players) {
    const start = f.story.events.filter(e => e.owner_pid === p.pid && e.kind === "spawn" &&
      e.tick === 0 && !e.hallucination && e.ready === true);
    const pool = start.filter(e => ["SCV", "Drone", "Probe"].includes(e.unit));
    if (pool.length !== 12 || new Set(pool.map(e => e.tag)).size !== 12) return "non-12-start";
    if (pool.some(e => e.unit !== workers[p.race])) return "player-race-conflict";
    if (start.filter(e => e.unit === bases[p.race]).length !== 1) return "unverified-main";
  }
  return null;
}

type Step = { item: string; kind: "building" | "unit" | "upgrade" | "attachment"; start: number | null;
  end: number | null; basis: "tracker" | "reconstructed" | "completion-only"; status: "finished" | "interrupted" | "unfinished";
  x?: number; y?: number };

/** A construction site has an actual start. For trained units we retain
 * the birth tick even when no trustworthy production start is available. */
function chronology(events: Site[], production: Order[]) {
  const started = new Map<number, Step>();
  const byEnd = new Map<string, number[]>();
  const steps: Step[] = [];
  for (const row of production) {
    if (row.queued || row.start >= row.end || row.start < 0) continue;
    const k = row.name + ":" + row.end;
    const values = byEnd.get(k) ?? [];
    for (let i=0; i<row.count; ++i) values.push(row.start);
    byEnd.set(k, values);
  }
  for (const e of events) {
    if (e.tick <= 0 || e.hallucination) continue;
    const site = started.get(e.tag);
    if (site && ["ready","death","retire","owner","type"].includes(e.kind)) {
      if (e.kind === "ready" || e.kind === "death") {
        site.end = e.tick;
        site.status = e.kind === "ready" ? "finished" : "interrupted";
      }
      started.delete(e.tag);
    }
    // A reattached add-on can change its type without a construction event.
    // Keep that as evidence of a swap, never as a second purchase.
    if (e.kind === "type" && /^(Barracks|Factory|Starport)(TechLab|Reactor)$/.test(e.unit)) {
      steps.push({item:e.unit, kind:"attachment", start:e.tick, end:e.tick, basis:"tracker", status:"finished"});
      continue;
    }
    const research = e.kind === "upgrade" && e.upgrade && upgrades.has(e.upgrade.toLowerCase());
    const item = research ? e.upgrade! : e.unit;
    if (!research && (e.kind !== "spawn" && !(e.kind === "type" && morphs.has(item)))) continue;
    const kind = research ? "upgrade" : structures.has(item) ? "building" : units.has(item) ? "unit" : null;
    if (!kind) continue;
    const point = kind === "building" ? {x:e.x, y:e.y} : {};
    if (e.kind === "spawn" && !e.ready) {
      const row: Step = { item, kind, start:e.tick, end:null, basis:"tracker", status:"unfinished", ...point };
      steps.push(row);
      started.set(e.tag, row);
      continue;
    }
    const start = byEnd.get(item + ":" + e.tick)?.shift() ?? null;
    steps.push({item, kind, start, end:e.tick, basis:start === null ? "completion-only" : "reconstructed",
      status:"finished", ...point});
  }
  return steps.sort((a,b) => (a.start ?? a.end!) - (b.start ?? b.end!));
}

function side(f: Facts, p: Player) {
  const events = f.story.events.filter(e => e.owner_pid === p.pid);
  const production = (f.story.production ?? []).filter(e => e.pid === p.pid);
  const steps = chronology(events, production);
  const main = events.find(e => e.tick === 0 && e.unit === bases[p.race])!;
  const samples = f.economy.filter(row => row.pid === p.pid);
  const points = [];
  let i = 0;
  for (let at=60; at <= Math.min(1200,f.game_seconds); at+=60) {
    const tick = Math.round(at*hertz);
    while (i+1 < samples.length && samples[i+1].tick <= tick) i++;
    const s = samples[i];
    if (!s || s.tick > tick || tick - s.tick > hertz*12) continue;
    points.push({ at, tick:s.tick, workers:s.workers, bankM:s.minerals, bankG:s.gas,
      incomeM:s.mineral_rate, incomeG:s.gas_rate, armyM:s.forces_minerals, armyG:s.forces_gas,
      lossesM:s.lost_minerals, lossesG:s.lost_gas, used:s.used == null ? null : s.used/4096,
      cap:s.cap == null ? null : Math.min(200,s.cap/4096) });
  }
  return { pid:p.pid, name:p.name, race:p.race, result:p.result, startWorkers:12, x:main.x, y:main.y,
    apm:p.apm ?? null, reportedMmr:p.replay_mmr ?? null, steps, points };
}

export function evidence(f: Facts, header: Header) {
  const reason = eligibility(f, header);
  const base = { patch:f.patch, build:f.base_build, gameKey:header.replayId, playedAt:header.playedAt };
  return reason ? {...base, reason} : {...base, map:f.map, ticks:f.elapsed_gameloops,
    seconds:f.game_seconds, players:f.players.map(p => side(f,p))};
}
