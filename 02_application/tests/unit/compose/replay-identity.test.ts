import { describe, expect, it } from "vitest";
import { executeCompatibility, type CompatibilityPayload } from "../../../src/compose-compat/engine.js";
import type { ReplayMetadata, Match } from "../../../src/domain/entities/match.js";
import { toGameSession } from "../../../src/domain/entities/game-session.js";
import { profileOpponentId, validToon } from "../../../src/domain/value-objects/sc2-profile.js";

type Records = NonNullable<CompatibilityPayload["records"]>;
const empty: Records = { matches: [], opponents: [], candidates: [] };
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, seconds)).toISOString();
const local = "MyPlayer";
const profile = "2-S2-1-16215737210316521472";
const mirror = "2-S2-2-16215737210316521472";
const barcode = "IIIIIIIIII";

async function detect(records: Records, start: number, name: string, id = "live" + start, finished = false) {
  return await executeCompatibility("registerDetectedGame", {
    records, userName: local,
    session: {
      id, startedAt: at(start), detectedAt: at(start + (finished ? 45 : 1)), mode: "ranked-1v1", isActive: true,
      players: [
        { name: local, race: "Terran", isUser: true, result: finished ? "Defeat" : "Undecided" },
        { name, race: "Protoss", result: finished ? "Victory" : "Undecided" }
      ]
    }
  }) as { records: Records; result: { match: Match; previousMeetings: { encounters: number; wins: number; losses: number } } };
}

function file(start: number, name: string, toon: string, result: "win" | "loss" = "loss"): ReplayMetadata {
  return {
    replayPath: "C:/replays/" + start + ".SC2Replay", replaySha256: start.toString(16).padStart(64, "0"),
    durationSeconds: 45, playedAt: at(start + 45), map: start ? "Washout LE" : "Rainfall LE",
    players: [
      { name, race: "Protoss", toon, result: result === "win" ? "loss" : "win" },
      { name: local, race: "Terran", toon: "2-S2-1-456", result }
    ]
  };
}

async function liveWithProfile(records: Records, start: number, info: Record<string, unknown>, id?: string) {
  const session = toGameSession({ displayTime: 1, players: [
    { name: local, isUser: true, race: "Terran", toon: "0-S2-0-0" },
    { name: barcode, race: "Protoss", ...info }
  ] }, at(start + 1));
  expect(session.players[0].profileLink).toBeUndefined();
  return await executeCompatibility("registerDetectedGame", {
    records, userName: local, session: { ...session, id: id ?? session.id }
  }) as Awaited<ReturnType<typeof detect>>;
}

async function link(records: Records, metadata: ReplayMetadata, sync = false) {
  return await executeCompatibility(sync ? "syncReplay" : "processReplay", {
    records, metadata, userName: local, file: { path: metadata.replayPath, modifiedAt: metadata.playedAt! }
  }) as { records: Records; result: { match: Match } | null };
}

describe("Compose live registration, replay watcher and archive sync", () => {
  it("keeps the realm and full profile identifier when live SC2 supplies a toon", async () => {
    const original = await link(empty, file(0, barcode, profile), true);
    const next = await liveWithProfile(original.records, 80, {
      ladder: { toon: profile }, profile: "battlenet:://starcraft/profile/2/998877"
    });
    expect(next.result.previousMeetings).toEqual({ encounters: 1, wins: 0, losses: 1 });
    expect(next.result.match.opponentId).toBe(profileOpponentId(profile));
    const other = await liveWithProfile(original.records, 80, { ladder: { toon: mirror } });
    expect(other.result.match.opponentId).toBe(profileOpponentId(mirror));
    expect(other.result.previousMeetings.encounters).toBe(0);
  });

  it("reconnects an opaque live link after conversion to a replay profile", async () => {
    const info = { profile: "battlenet:://starcraft/profile/2/998877" };
    const game = await liveWithProfile(empty, 0, info);
    const saved = await link(game.records, file(0, barcode, profile), true);
    expect(saved.records.matches).toMatchObject([{ opponentId: profileOpponentId(profile) }]);
    const next = await liveWithProfile(saved.records, 80, info);
    expect(next.result.previousMeetings.losses).toBe(1);
    expect(next.records.opponents).toHaveLength(1);
    const different = await liveWithProfile(saved.records, 80, { profile: "battlenet:://starcraft/profile/2/998878" });
    expect(different.result.previousMeetings.encounters).toBe(0);
  });

  it("uses a late native id to join a provisional barcode without dropping its notes", async () => {
    const earlier = await link(empty, file(0, barcode, profile), true);
    const provisional = await detect(earlier.records, 80, barcode, "same");
    const records = { ...provisional.records, opponents: provisional.records.opponents.map(o =>
      o.id === provisional.result.match.opponentId ? { ...o, notes:["new"] } : { ...o, notes:["old"] }) };
    const seen = await liveWithProfile(records, 80, { toon: profile }, "same");
    expect(seen.records.opponents).toHaveLength(1);
    expect(seen.records.opponents[0].notes).toEqual(expect.arrayContaining(["new", "old"]));
    expect(seen.result.previousMeetings.losses).toBe(1);
    expect(seen.records.matches).toHaveLength(2);
    expect(seen.records.matches.every(m => m.opponentId === profileOpponentId(profile))).toBe(true);
  });

  it("leaves an older confirmed profile alone when a late toon refutes an initial name match", async () => {
    const game = await link(empty, file(0, "Rival", profile), true);
    const earlier = { ...game.records, opponents: game.records.opponents.map(o => ({...o, notes:["only here"]})) };
    const guessed = await detect(earlier, 80, "Rival", "same");
    const seen = await liveWithProfile(guessed.records, 80, { toon: mirror, name: "Rival" }, "same");
    expect(seen.result.previousMeetings.encounters).toBe(0);
    expect(seen.result.match.opponentId).toBe(profileOpponentId(mirror));
    expect(seen.records.matches).toHaveLength(2);
    expect(seen.records.opponents.find(o => o.id === profileOpponentId(profile))).toMatchObject({
      encounters:1, losses:1, notes:["only here"]
    });
    expect(seen.records.opponents.find(o => o.id === profileOpponentId(mirror))).toMatchObject({
      encounters:1, losses:0, notes:[]
    });
  });

  it("never attaches a previous game's late replay to a rematch already in progress", async () => {
    const rematch = await detect(empty, 54, "Opponent");
    const stale = await link(rematch.records, file(0, "Opponent", profile));
    expect(stale.result).toBeNull();
    const both = await link(stale.records, file(0, "Opponent", profile), true);
    expect(both.records.matches).toHaveLength(2);
  });

  it("announces zero prior games on the first poll and excludes exactly this row on a rematch", async () => {
    const first = await detect(empty, 0, "Opponent");
    const again = await detect(first.records, 0, "Opponent", "restart");
    expect(first.result.previousMeetings).toEqual({ encounters: 0, wins: 0, losses: 0 });
    expect(again.result.previousMeetings.encounters).toBe(0);
    const ended = await link(again.records, file(0, "Opponent", profile));
    const poll = await detect(ended.records, 0, "Opponent", "delayed-result", true);
    expect(poll.records.matches).toHaveLength(1);
    const next = await detect(poll.records, 55, "Opponent");
    expect(next.records.matches).toHaveLength(2);
    expect(next.result.previousMeetings).toEqual({ encounters: 1, wins: 0, losses: 1 });
    expect((await detect(next.records, 55, "Opponent")).result.previousMeetings).toEqual(next.result.previousMeetings);
  });

  it("does not turn a late client result into a win and a loss when the replay was imported first", async () => {
    const original = await link(empty, file(40, "Rival", profile, "win"), true);
    const latePoll = await detect(original.records, 41, "Rival", "stale-status", true);
    expect(latePoll.records.matches).toMatchObject([{ result: "win", id: original.records.matches[0].id }]);
    expect(latePoll.result.previousMeetings.encounters).toBe(0);
    expect(latePoll.records.opponents).toMatchObject([{ encounters: 1, wins: 1, losses: 0 }]);
    expect((await detect(latePoll.records, 86, "Rival", "rematch")).records.matches).toHaveLength(2);
  });

  it("does not overwrite a legacy game when the next recording reuses the same path and map", async () => {
    const earlier = file(50, "Rival", profile, "loss");
    const previous = await link(empty, earlier, true);
    const legacy = { ...previous.records.matches[0], replaySha256: undefined, replayGameId: undefined };
    const next = await link({ ...previous.records, matches: [legacy] },
      { ...file(110, "Rival", profile, "win"), replayPath: earlier.replayPath }, true);
    expect(next.records.matches).toHaveLength(2);
    expect(next.records.matches.find(m => m.id === legacy.id)?.result).toBe("loss");
    expect(next.records.opponents).toMatchObject([{ encounters: 2, wins: 1, losses: 1 }]);
  });

  it("recognizes the same replay under a different name without swallowing a genuine quick rematch", async () => {
    const payload = file(0, "Player", profile, "win");
    const original = await link(empty, payload, true);
    const copy = await link(original.records, { ...payload, replayPath: "C:/moved/copy.SC2Replay" }, true);
    expect(copy.records.matches).toHaveLength(1);
    const rematch = await link(copy.records, file(52, "Player", profile), true);
    expect(rematch.records.matches).toHaveLength(2);
    expect(rematch.records.opponents).toHaveLength(1);
    expect(rematch.records.opponents[0]).toMatchObject({ encounters: 2, wins: 1, losses: 1 });
  });

  it("merges two provisional barcode cards by verified profile and preserves annotations", async () => {
    const a = await link((await detect(empty, 0, barcode)).records, file(0, barcode, profile, "win"));
    const b = await detect(a.records, 80, barcode);
    expect(b.records.opponents).toHaveLength(2);
    const annotated = b.records.opponents.map((o, i) => ({
      ...o, notes: [String(i)], raceProfiles: { Protoss: { updatedAt: at(i), notes: ["p" + i], strategyTags: ["t" + i] } }
    }));
    const done = await link({ ...b.records, opponents: annotated }, file(80, barcode, profile));
    expect(done.records.opponents).toHaveLength(1);
    const [o] = done.records.opponents;
    expect(o).toMatchObject({ encounters: 2, wins: 1, losses: 1, profileToon: profile });
    expect(o.notes).toEqual(expect.arrayContaining(["0", "1"]));
    expect(o.raceProfiles?.Protoss?.notes).toEqual(expect.arrayContaining(["p0", "p1"]));
    expect(o.raceProfiles?.Protoss?.strategyTags).toEqual(expect.arrayContaining(["t0", "t1"]));
    expect(done.records.matches.every(m => m.opponentId === o.id)).toBe(true);
    expect(done.result?.match.opponentId).toBe(o.id);
  });

  it("does not collapse different profiles on equal nicknames and BattleTags across realms", async () => {
    const a = await link(empty, file(0, "Same", profile), true);
    const next = await detect(a.records, 90, "Same");
    const b = await link(next.records, file(90, "Same", mirror, "win"));
    const tagged = b.records.opponents.map(o => ({ ...o, battleTag: "Shared#234" }));
    const rescan = await link({ ...b.records, opponents: tagged }, file(90, "Same", mirror, "win"), true);
    expect(rescan.records.opponents).toHaveLength(2);
    expect(rescan.records.opponents.find(o => o.id === profileOpponentId(profile))).toMatchObject({ wins: 0, losses: 1 });
    expect(rescan.records.opponents.find(o => o.id === profileOpponentId(mirror))).toMatchObject({ wins: 1, losses: 0 });
  });

  it("never links a stale, unrelated or ambiguous replay just because there is an open row", async () => {
    const a = await detect(empty, 500, "Opponent");
    for (const other of [file(500, "SomeoneElse", mirror), file(0, "Opponent", profile), file(500, local, profile)]) {
      const result = await link(a.records, other);
      expect(result.result).toBeNull();
      expect(result.records.matches[0].replayPath).toBeUndefined();
    }
  });

  it("distinguishes a new session from a previous resolved game even if its replay is missing", async () => {
    const a = await detect(empty, 0, "Opponent", "prior", true);
    const b = await detect(a.records, 59, "Opponent");
    expect(b.records.matches).toHaveLength(2);
    expect(b.result.previousMeetings.losses).toBe(1);
  });

  it("recognizes an equivalent recording with a different archive hash and follows the moved file", async () => {
    const original = { ...file(0,"Player",profile), replayGameId:"a".repeat(64) };
    const first = await link(empty, original, true);
    const replayPath = "C:/replays/renamed.SC2Replay";
    const byGame = await link(first.records, { ...original, replaySha256:"f".repeat(64), replayPath }, true);
    expect(byGame.records.matches).toMatchObject([{id:first.records.matches[0].id, replayPath}]);
    const next = await link(byGame.records, { ...file(59,"Player",profile), replayGameId:"b".repeat(64), replayPath }, true);
    expect(next.records.matches).toHaveLength(2);
  });

  it("repairs two legacy paths for one loss only after comparing both recordings and retains annotations", async () => {
    const original = file(0,"Player",profile);
    const initial = await link(empty, original, true);
    const prior = { ...initial.records.matches[0], replaySha256:undefined, replayGameId:undefined, notes:["original"], createdAt:at(46) };
    const duplicate = { ...prior, id:"second", replayPath:"C:/duplicate.SC2Replay", favorite:true,
      result:"win" as const, notes:["second note"], createdAt:at(47) };
    const first = await link({ ...initial.records, matches:[prior,duplicate] },original,true);
    expect(first.records.matches).toHaveLength(2);
    const last = await link(first.records,{ ...original,replayPath:duplicate.replayPath },true);
    expect(last.records.matches).toMatchObject([{id:prior.id, result:"loss", favorite:true, notes:["original","second note"]}]);
    expect(last.records.opponents[0]).toMatchObject({encounters:1, wins:0,losses:1});
  });

  it("keeps the previous ladder snapshot on offline archive sync and an empty live lookup", async () => {
    const replay = file(0, "Opponent", profile);
    const original = await link(empty, replay, true);
    const opponentId = original.records.opponents[0].id;
    const candidate = {
      id: "snapshot", source: "SC2Pulse", opponentId, nickname: "Opponent", race: "Protoss" as const,
      aliases: [], mmr: 4400, selected: true, confidenceScore: 100, capturedAt: at(0)
    };
    const sync = await link({ ...original.records, candidates: [candidate] }, replay, true);
    expect(sync.records.candidates).toEqual([candidate]);
    const next = await detect(sync.records, 60, "Opponent");
    expect(next.records.candidates).toEqual([candidate]);
  });

  it("does not use the computer player's shared placeholder as a ladder id", () => {
    for (const value of ["0--0-0", "0-S2-0-0", "2-S2-1-0", "", undefined]) expect(validToon(value)).toBeUndefined();
    expect(validToon(profile)).toBe(profile);
  });
});
