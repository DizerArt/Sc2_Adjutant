import { describe, expect, it } from "vitest";
import { parsePostmatchPayload } from "../../../src/renderer/postmatch/postmatch-data.js";

const syntheticFacts = { id: "synthetic-show", duration: 20, timeline_seconds: 17, flight_seconds: 2.4, game_seconds: 600, elapsed_gameloops: 13440, map: "Synthetic map", teams: [{ label: "Fixture A" }, { label: "Fixture B" }], events: [{ id: "loss-1", tick: 20, at: 1, team: 0, unit: "SyntheticUnit", owner_name: null, x: null, y: null }], resource_timeline: [{ tick: 20, at: 1, team: 0, minerals: null, gas: null }], story: { schema_version: 1, bounds: null, events: [], movement: { schema_version: 1, status: "unavailable", samples: [] } } };

describe("local post-match data", () => {
  it("accepts four actual FFA teams while rejecting a team index outside the roster", () => {
    const facts={...syntheticFacts,teams:Array.from({length:4},(_,i)=>({label:`Player ${i+1}`})),events:[{...syntheticFacts.events[0],team:3}],resource_timeline:[{...syntheticFacts.resource_timeline[0],team:2}]};
    expect(parsePostmatchPayload(facts,"synthetic-show")?.events).toEqual(facts.events.map(event=>({...event,icon:null})));
    expect(parsePostmatchPayload({...facts,events:[{...facts.events[0],team:4}]},"synthetic-show")).toBeNull();
    expect(parsePostmatchPayload({...facts,story:{...facts.story,events:[{tick:1,at:1,team:4}]}},"synthetic-show")).toBeNull();
    expect(parsePostmatchPayload({...facts,teams:facts.teams.map(team=>({...team,label:"x".repeat(512)}))},"synthetic-show")).not.toBeNull();
    expect(parsePostmatchPayload({...facts,teams:facts.teams.map(team=>({...team,label:"x".repeat(513)}))},"synthetic-show")).toBeNull();
  });
  it("preserves unknown coordinates and resources without fabricating map bounds", () => {
    const parsed = parsePostmatchPayload(syntheticFacts, "synthetic-show");
    expect(parsed?.resource_timeline).toEqual(syntheticFacts.resource_timeline);
    expect(parsed?.map_background).toMatchObject({ status: "unavailable" });
    expect((parsed?.story as Record<string, unknown>).bounds).toBeNull();
  });
  it("rejects mismatched, malformed and unbounded facts", () => {
    expect(parsePostmatchPayload(syntheticFacts, "another-show")).toBeNull();
    for (const invalid of [{ duration: Infinity }, { teams: [] }, { story: null }, { events: [{ ...syntheticFacts.events[0], team: 3 }] }, { events: [{ ...syntheticFacts.events[0], at: -1 }] }, { events: Array(10001).fill(syntheticFacts.events[0]) }]) expect(parsePostmatchPayload({ ...syntheticFacts, ...invalid }, "synthetic-show")).toBeNull();
  });
});
