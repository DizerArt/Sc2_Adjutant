import { describe, expect, it } from "vitest";
import { eligibility, evidence, type Facts, type Header } from "../../../scripts/coach-lab/extract.js";

const header: Header = { playedAt: "2026-10-25T06:00:00Z", gameType: "1v1", replayId: "a".repeat(64) };

function duel(start = [12, 12]): Facts {
  const events: Facts["story"]["events"] = [];
  for (const [i, worker] of ["SCV", "Drone"].entries()) {
    for (let k = 0; k <= start[i]; k++) {
      events.push({ kind: "spawn", unit: k ? worker : i ? "Hatchery" : "CommandCenter",
        tag: 100 * i + k, tick: 0, owner_pid: i + 1, ready: true });
    }
  }
  return {
    elapsed_gameloops: 2240, game_seconds: 100, base_build: 98745, patch: "5.0.17", map: "Example",
    players: [
      { pid: 1, name: "A", human: true, race: "Terran", team: 0, result: "win" },
      { pid: 2, name: "B", human: true, race: "Zerg", team: 1, result: "loss" }
    ],
    story: { events }, economy: []
  };
}

describe("Offline LotV reference database", () => {
  it("checks both starting economies, even if a filename or version says otherwise", () => {
    expect(eligibility(duel(), header)).toBeNull();
    for (const pool of [[8, 8], [12, 8], [6, 12], [13, 12]]) {
      expect(eligibility(duel(pool), header)).toBe("non-12-start");
    }
    const repeated = duel();
    repeated.story.events[1].tag = repeated.story.events[2].tag;
    expect(eligibility(repeated, header)).toBe("non-12-start");
    expect(eligibility({ ...duel(), patch: "5.0.16" }, header)).toBe("excluded-patch");
    expect(eligibility(duel(), { ...header, playedAt: "2015-07-07" })).toBe("not-lotv");
    expect(eligibility(duel(), { ...header, gameType: "2v2" })).toBe("unsupported-roster");
    const vsAi = duel();
    vsAi.players[1].human = false;
    expect(eligibility(vsAi, header)).toBe("unsupported-roster");
    const conflict = duel();
    conflict.players[1].race = "Protoss";
    expect(eligibility(conflict, header)).toBe("player-race-conflict");
  });

  it("keeps interruptions and swaps apart from purchases and labels timing sources", () => {
    const f = duel();
    f.story.events.push(
      { tick: 10, tag: 200, owner_pid: 1, kind: "spawn", unit: "Barracks", ready: false },
      { tick: 65, tag: 200, owner_pid: 1, kind: "death", unit: "Barracks" },
      { tick: 502, tag: 208, owner_pid: 1, kind: "type", unit: "FactoryTechLab", ready: true },
      { tick: 709, tag: 209, owner_pid: 1, kind: "spawn", unit: "Cyclone", ready: true },
      { tick: 720, tag: 210, owner_pid: 1, kind: "spawn", unit: "Marine", ready: true },
      { tick: 725, tag: 211, owner_pid: 1, kind: "spawn", unit: "Marine", ready: true, hallucination: true },
      { tick: 978, tag: 212, owner_pid: 1, kind: "spawn", unit: "Bunker", ready: false }
    );
    f.story.production = [
      { pid: 1, start: 200, end: 709, name: "Cyclone", kind: "unit", count: 1, queued: false },
      { pid: 1, start: 201, end: 720, name: "Marine", kind: "unit", count: 1, queued: true }
    ];
    f.economy.push(
      { pid: 1, tick: 1250, cap: 212 * 4096, used: 201 * 4096, workers: 22 },
      { pid: 1, tick: 1345, cap: 20 * 4096, used: 16 * 4096, workers: 24 },
      { pid: 2, tick: 10, workers: 15 }
    );
    const r = evidence(f, header);
    if (!("players" in r)) throw new Error("Missing duel");
    expect(r.players[0].steps).toMatchObject([
      { item: "Barracks", start: 10, end: 65, status: "interrupted" },
      { item: "Cyclone", start: 200, end: 709, basis: "reconstructed" },
      { item: "FactoryTechLab", kind: "attachment" },
      { item: "Marine", start: null, end: 720, basis: "completion-only" },
      { item: "Bunker", start: 978, end: null, status: "unfinished" }
    ]);
    expect(r.players[0].points).toMatchObject([{ at: 60, tick: 1250, used: 201, cap: 200, workers: 22 }]);
    expect(r.players[1].points).toEqual([]);
  });
});
