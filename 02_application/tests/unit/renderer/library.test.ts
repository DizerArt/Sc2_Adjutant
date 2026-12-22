import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Opponent, profileNotes } from "../../../src/domain/entities/opponent.js";
import type { MatchHistoryItem } from "../../../src/application/use-cases/list-match-history.js";
import type { BuildNote, NoteEntry } from "../../../src/shared/ipc/notebook.js";
import { groupMaps, mapKey, matchups, notedPlayers, playerNotes, score } from "../../../src/renderer/library/library-data.js";
import { arrange, baseDuration, buildKinds, buildRaces, readyAt, itemLabel, palette, parseSeconds, timelineLength, toPixel, toSecond } from "../../../src/renderer/library/build-plan.js";
import { BuildTimeline } from "../../../src/renderer/library/BuildTimeline.js";
import { invalidReason } from "../../../src/renderer/library/NoteEditor.js";
import { MapDirectory } from "../../../src/renderer/library/MapDirectory.js";
import { isResearch } from "../../../src/renderer/analysis/roster-data.js";
import icons from "../../../resources/sc2-unit-icons.json" with { type: "json" };

const date = "2026-02-02T09:30:00Z";
const player: Opponent = {
  id: "p", nickname: "Nova", race: "Zerg", battleTag: "Tag#1234", aliases: ["Secret name"],
  notes: ["General"], strategyTags: [], createdAt: date, updatedAt: date,
  encounters: 0, wins: 0, losses: 0,
  raceProfiles: { Terran: { updatedAt: date, notes: ["Early push", "Third base"] } },
};
function game(id: string, map?: string, result: "win" | "loss" | "unknown" = "win", opponentRace = "Zerg"): MatchHistoryItem {
  return {match: {id, opponentId: player.id, playedAt: date, map, result, playerRace: "Terran",
    opponentRace: opponentRace as Opponent["race"], favorite: false, notes: [], createdAt: date, updatedAt: date }, opponent:player};
}
const games = [game("a"," Blackrock  LE "),game("b","Blackrock LE","loss"), game("c","blackrock le","unknown"),
  game("d","Blackrock LE","win","Protoss"),game("e","Rainfall LE"),game("f"),game("a","Blackrock LE")];
const note: NoteEntry = {id:"1",revision:1,updatedAt:date,content:{kind:"map",title:"Blackrock LE",text:"Look for drops"}};
describe("Map directory", () => {
  it("counts unique games including missing maps, and separates unresolved results from losses", () => {
    const maps = groupMaps(games, [], [note]);
    expect(maps[0].id).toBe("blackrock le");
    expect(maps[0].notes).toEqual([note]);
    expect(maps[0].image).toMatch(/^[a-f0-9]{64}$/);
    expect(score(maps[0].matches)).toEqual({games:4,wins:2,losses:1,unknown:1,winRate:67});
    expect(matchups(maps[0].matches).map(m => [m.race,m.games,m.winRate])).toEqual([
      ["Terran",0,null],["Zerg",3,50],["Protoss",1,100],
    ]);
    expect(maps.at(-1)?.matches).toHaveLength(1);
    expect(maps.reduce((n, m) => n + m.matches.length, 0)).toBe(6);
    expect(mapKey("At Eternity’s Edge LE")).toBe(mapKey("At Eternity's Edge LE"));
    expect(mapKey("Sanctuary III LE")).not.toBe(mapKey("Sanctuary LE"));
  });
  it("keeps pinned ladder vetos accessible and linked to the exact match", () => {
    const maps = groupMaps(games, [{id:"rainfall le",struck:true,pinned:true}], []);
    expect(maps[0].title).toBe("Rainfall LE");
    const html = renderToStaticMarkup(createElement(MapDirectory, {maps, locale:"ru", selected:null, onSelect:()=>{},
      onMatch:()=>{}, onNotes:()=>{}, onMark:async()=>{} }));
    expect(html).toContain('data-match="e"');
    expect(html).toContain('data-struck="true" data-pinned="true"');
    expect(html).toContain("Вернуть карту");
  });
});

describe("Player notebook", () => {
  it("keeps the original general notes on the main race after adding race notes", () => {
    const mixed = { ...player, race: "Terran" as const };
    expect(profileNotes(mixed, "Terran")).toEqual({
      visible: ["Early push", "Third base", "General"], scoped: ["Early push", "Third base"], general: ["General"],
    });
    expect(profileNotes(player, "Terran").visible).toEqual(["Early push", "Third base"]);
    expect(profileNotes(player, "Zerg").visible).toEqual(["General"]);
    expect(profileNotes(player, "Unknown").visible).toEqual(["General"]);
    expect(profileNotes(player, "Protoss").visible).toEqual([]);
  });
  it("filters out players with no notes and preserves indices and race scopes", () => {
    const players = [player, {...player,id:"x",notes:["  "], raceProfiles:{}}];
    expect(notedPlayers(players, "")).toHaveLength(1);
    for (const q of ["secret", "nova", "GENERAL", "Third base", "Tag#"]) expect(notedPlayers(players, q)[0].player).toBe(player);
    expect(notedPlayers(players, "no match")).toHaveLength(0);
    expect(playerNotes(player)[2]).toEqual({index:1,race:"Terran",text:"Third base"});
    const full = [{...player, notes:["a","b","c","d","e"]}];
    const draft = {kind:"player" as const, opponentId: "p",race:"Unknown" as const, text:"Updated"};
    expect(invalidReason(draft,full,"ru")).toContain("5");
    expect(invalidReason({...draft,original:playerNotes(full[0])[0]},full,"ru")).toBeUndefined();
  });
});

describe("Visual build plans", () => {
  it("reserves production intervals, including captured times and old notes", () => {
    const barracks = { item:"Barracks", second:13, count:1, comment:"" };
    expect(readyAt(barracks)).toBe(59);
    const first = { ...barracks, duration: 54 };
    const layout = arrange([first, {...first, second:50}, {...first, second:74}], 240);
    expect(layout.items.map(x => x.lane)).toEqual([0,1,0]);
    expect(layout.items[0]).toMatchObject({width:216, end:67});
    expect(readyAt({...first,count:5})).toBe(67);
    expect(baseDuration("SCV")).toBe(12);
    expect(baseDuration("MULE")).toBe(0);
    expect(baseDuration("action")).toBe(0);
    for (const race of buildRaces) for (const kind of buildKinds) for (const id of palette(race,kind,""))
      if (id !== "MULE") expect(baseDuration(id)).toBeGreaterThan(0);
  });
  it("marks every quarter minute and stops at the last full minute in both build views", () => {
    const build: BuildNote = {kind:"build",race:"Terran",title:"Timing",text:"",steps:[
      { second:45, item:"Barracks",count:1,comment:"" },
    ]};
    for (const onChange of [undefined, () => {}]) {
      const html = renderToStaticMarkup(createElement(BuildTimeline, { build, locale:"en", onChange }));
      expect(html.match(/class="ruler-minute"/g)).toHaveLength(10);
      expect(html.match(/class="ruler-time"/g)).toHaveLength(11);
      expect([...html.matchAll(/data-seconds="(\d+)"/g)].map(m=>Number(m[1])))
        .toEqual(Array.from({length:10}, () => [15,30,45]).flat());
      expect(html).toContain(">10:00</span>");
    }
  });
  it("uses the full visible ruler without clipping late orders or exceeding two hours", () => {
    expect(timelineLength(770,100,600,0)).toBe(600);
    expect(timelineLength(2000,100,600,0)).toBe(1200);
    expect(timelineLength(2000,360,600,601)).toBe(720);
    expect(timelineLength(980,60,600,7191)).toBe(7200);
  });
  it("accepts game times, maps cursor pixels in both directions and keeps ties on separate rows", () => {
    expect(["1:24","84","0:00","120:00","1:60","120:01","", "-2"].map(parseSeconds))
      .toEqual([84,84,0,7200,undefined,undefined,undefined,undefined]);
    for (const scale of [60,100,150,240,360]) {
      for (const t of [0,1,15,30,45,77,1123,7200]) expect(toSecond(toPixel(t,scale),scale)).toBe(t);
    }
    const layout = arrange([120,30,30,31,50].map(second => ({second,item:"Marine",count:1,comment:""})), 120);
    expect(layout.items.map(row => [row.index,row.lane])).toEqual([[1,0],[2,1],[3,2],[4,3],[0,0]]);
    expect(layout.last).toBe(138);
    expect(layout.items[0].width).toBe(36);
  });
  it("covers every local research series, including individual artwork per level", () => {
    const research = new Set<string>();
    for (const race of buildRaces) for (const kind of buildKinds) {
      for (const item of palette(race,kind,"")) {
        if (kind === "upgrade") {
          research.add(item);
          expect(isResearch(item)).toBe(true);
        } else expect(icons.versus).toHaveProperty(item);
      }
    }
    expect(research).toEqual(new Set(Object.keys(icons.upgrades)));
    const tiers = [...research].filter(x => x.endsWith("Level1"));
    expect(tiers).toHaveLength(15);
    for (const first of tiers) {
      const keys = [1,2,3].map(n => first.slice(0,-1)+n);
      const urls = keys.map(k => icons.upgrades[k as keyof typeof icons.upgrades]);
      expect(urls.every(Boolean) && new Set(urls).size === 3).toBe(true);
    }
    expect(palette("Terran","unit","барак")).toContain("Barracks");
    expect(palette("Protoss","unit","Shields +3")).toContain("ProtossShieldsLevel3");
    expect(itemLabel("Marine","ru")).toBe("марик");
  });
  it("reopens the same timeline from a saved plan with its actions and amounts", () => {
    const build: BuildNote = {kind:"build",race:"Terran",title:"Timing",text:"",steps:[
      { second:240,item:"Marine",count:8,comment:"" }, { second:255,item:"action",count:1,comment:"Push" },
    ]};
    const html = renderToStaticMarkup(createElement(BuildTimeline, {build,locale:"en"}));
    expect(html).toContain("4:15");
    expect(html).toContain("Push");
    expect(html).toContain("Marine ×8");
    expect(html).not.toContain("palette-icons");
    expect(invalidReason(build,[],"en")).toBeUndefined();
    expect(invalidReason({...build,steps:[{...build.steps[1],comment:" "}]},[],"en")).toBeTruthy();
  });
});
