// Optional offline calibration on the user's own duels. No network, no
// persistent identifiers in the output, no change to the application's DB.
import { readFileSync } from "node:fs";
import sc2Reader from "@replaysremastered/sc2readerjs";
import { readPostmatchFacts } from "../../src/compose-compat/postmatch-facts.js";
import { eligibility, type Facts } from "./extract.js";
import { validToon } from "../../src/domain/value-objects/sc2-profile.js";

const paths: unknown = JSON.parse(readFileSync(0, "utf8"));
if (!Array.isArray(paths) || !paths.every(p => typeof p === "string" && /\.sc2replay$/i.test(p))) {
  throw Error("Provide a JSON list of local .SC2Replay files on stdin");
}
const groups = new Map<string, number>();
const games = new Set<string>();
const excluded: Record<string, number> = {};
const rows = [];
function skip(why: string) { excluded[why] = (excluded[why] ?? 0) + 1; }

for (const path of paths) {
  try {
    const header = await sc2Reader.loadReplaySummary(path);
    if (header.gameType !== "1v1" || header.replayType !== "multiplayer") { skip("format"); continue; }
    if (games.has(header.replayId)) { skip("duplicate"); continue; }
    const f = await readPostmatchFacts(path) as unknown as Facts & {blizzard_map?:boolean};
    const reason = eligibility(f, header);
    if (reason) { skip(reason); continue; }
    if (!f.blizzard_map) { skip("custom"); continue; }
    if (f.game_seconds < 240) { skip("short"); continue; }
    const seats = f.players.map(p => {
      const name = (s:string) => s.replace(/^(?:<[^>]+>\s*)+/, "").trim().toLowerCase();
      const match = header.players.filter(q=>name(q.name ?? "") === name(p.name));
      const toon = match.length === 1 && validToon(match[0].toon ?? undefined);
      if (!toon || !p.replay_mmr || p.replay_mmr<1 || p.replay_mmr>10000 || !p.apm || p.apm>10000) return null;
      if (!groups.has(toon)) groups.set(toon, groups.size+1);
      const samples = f.economy.filter(e => e.pid === p.pid && e.tick > 0 && e.tick <= 22.4 * 240);
      const last = samples.at(-1);
      if (!last || !last.workers || last.tick < 22.4 * 228 || samples.length < 24) return null;
      const banks = samples.flatMap(e => (e.mineral_rate && e.minerals != null && e.tick>=22.4*60)
        ? [60*e.minerals/e.mineral_rate] : []).sort((a,b)=>a-b);
      if (!banks.length) return null;
      const eligible = samples.filter(e => e.cap && e.cap < 200*4096 && e.used != null);
      const atCap = eligible.filter(e => e.used! >= e.cap!).length;
      const events = f.story.events.filter(e => e.owner_pid === p.pid && e.tick <= 22.4*240 && !e.hallucination);
      const workers = events.filter(e => e.tick > 0 && e.kind === "spawn" && ["Drone","SCV","Probe"].includes(e.unit));
      const firstExpansion = events.find(e => e.tick > 0 && e.kind === "spawn" && ["Hatchery","CommandCenter","Nexus"].includes(e.unit));
      if (!eligible.length || !workers.length || last.used == null || last.forces_minerals == null ||
          last.forces_gas == null || last.mineral_rate == null || last.gas_rate == null) return null;
      const total = last.forces_minerals+last.forces_gas;
      // Only run-local groups and the measurement label are kept separately.
      // No match result, opponent label, league, names or map enter features.
      return {
        group: groups.get(toon), race:p.race[0], mmr:p.replay_mmr,
        x: {
          apm: p.apm, bankSeconds:+banks[Math.floor(banks.length/2)].toFixed(2),
          cap:+(atCap/eligible.length).toFixed(3),
          workers:last.workers,trained:workers.length,firstWorker:Math.round(workers[0].tick/22.4),
          supply:last.used/4096, army:total, income:last.gas_rate+last.mineral_rate,
          expansion:firstExpansion?Math.round(firstExpansion.tick/22.4):240,
          lost:(last.lost_minerals??0)+(last.lost_gas??0)
        }
      };
    });
    if (!seats[0] || !seats[1] || seats[0].group === seats[1].group) { skip("labels-or-samples"); continue; }
    games.add(header.replayId);
    rows.push({ patch:f.patch, seats });
  } catch { skip("invalid"); }
}
console.log(JSON.stringify({scanned:paths.length,excluded,rows}));
