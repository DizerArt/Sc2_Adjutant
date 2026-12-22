import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { columnName, gridLimits, insertLine, newGrid, pasteCells, pasteFromHeader, removeLine, validGrid } from "../../../src/renderer/library/note-grid.js";
import { NoteTable } from "../../../src/renderer/library/NoteTable.js";
import { invalidReason } from "../../../src/renderer/library/NoteEditor.js";
import { copiedBuild } from "../../../src/renderer/library/MatchBuildPicker.js";
import { BuildTimeline } from "../../../src/renderer/library/BuildTimeline.js";
import type { BuildChoice, FreeNote } from "../../../src/shared/ipc/notebook.js";

describe("Free notes", () => {
  const blank: FreeNote = {kind:"note",title:"",text:""};
  it("can save a blank note independently of opponents and maps", () => {
    expect(invalidReason(blank,[],"ru")).toBeUndefined();
    expect(invalidReason({...blank,table:newGrid()},[],"en")).toBeUndefined();
    expect(invalidReason({...blank,table:[["a"],["b","c"]]},[],"en")).toBeTruthy();
    expect(invalidReason({kind:"map",title:"",text:""},[],"ru")).toBeTruthy();
  });
  it("adds and removes a row or column without mutating the old sheet", () => {
    const grid = [["One","Two"],["00:06","002"]];
    const columns = insertLine(grid,"col",1);
    expect(columns[1]).toEqual(["00:06","","002"]);
    const rows = insertLine(columns,"row",1);
    expect(rows[1]).toEqual(["","",""]);
    expect(removeLine(removeLine(rows,"col",1),"row",1)).toEqual(grid);
    expect(grid).toEqual([["One","Two"],["00:06","002"]]);
    expect([0,24,25,26,31].map(columnName)).toEqual(["A","Y","Z","AA","AF"]);
  });
  it("pastes tab-separated text at the active cell and expands the grid atomically", () => {
    const grid = [["a","b"],["c","d"]];
    const pasted = pasteCells(grid,{row:1,col:1},"00:45\tScout\t01\r\n01:20\t=SUM(A1)\t03\r\n")!;
    expect(pasted).toEqual([["a","b","",""],["c","00:45","Scout","01"],["","01:20","=SUM(A1)","03"]]);
    expect(grid[1][1]).toBe("d");
    expect(pasteCells(grid,{row:199,col:0},"one\ntwo")).toBeUndefined();
    expect(pasteCells(grid,{row:0,col:31},"a\tb")).toBeUndefined();
    expect(pasteCells(grid,{row:0,col:0},"a".repeat(gridLimits.cell+1))).toBeUndefined();
    expect(validGrid(newGrid(200,32))).toBe(true);
    expect(validGrid(newGrid(201,32))).toBe(false);
    expect(validGrid(newGrid(200,33))).toBe(false);
    expect(validGrid(Array.from({length:10},()=>Array<string>(30).fill("a".repeat(500))))).toBe(false);
  });
  it("uses custom headings alongside fallback letters without reserving the first row", () => {
    const rows = [["00:13","01","Depot"]];
    const headers = ["Время","", "<test>"];
    expect(validGrid(rows,headers)).toBe(true);
    expect(validGrid(rows,["short"])).toBe(false);
    expect(validGrid(rows,["", "bad\nheader", ""])).toBe(false);
    expect(validGrid(rows,["", "a".repeat(gridLimits.header + 1), ""])).toBe(false);
    const html = renderToStaticMarkup(createElement(NoteTable,{locale:"ru",rows,headers}));
    expect(html).toContain(">Время</th>");
    expect(html).toContain(">B</th>");
    expect(html).toContain(">&lt;test&gt;</th>");
    expect(html).toContain("00:13");
    const editor = renderToStaticMarkup(createElement(NoteTable,{locale:"en",rows,headers,change:()=>{}}));
    expect(editor).toContain('aria-label="Column name B"');
    expect(editor).toContain('value="Время"');
    expect(editor).toContain('placeholder="B"');
    expect(editor).toContain('aria-label="A1 · Время"');
  });
  it("can paste headings and rows together, keeping other columns and leading zeros", () => {
    const grid = [["00:45","A"],["01:30","B"]];
    const headings = ["Time","Old"];
    expect(pasteFromHeader(grid,headings,1,"Unit\tCount\r\nProbe\t003\r\n")).toEqual({
      headers:["Time","Unit","Count"],rows:[["00:45","Probe","003"],["01:30","B",""]]
    });
    expect(pasteFromHeader(grid,undefined,1,"Note\tResult\r\n")).toEqual({
      headers:["","Note","Result"],rows:[["00:45","A",""],["01:30","B",""]]
    });
    expect(pasteFromHeader(grid,headings,0,"a".repeat(gridLimits.header+1))).toBeUndefined();
    expect(pasteFromHeader(grid,headings,31,"A\tB")).toBeUndefined();
    expect(pasteFromHeader(grid,headings,0,"A\n"+"X".repeat(gridLimits.cell+1))).toBeUndefined();
    expect(grid).toEqual([["00:45","A"],["01:30","B"]]);
    expect(headings).toEqual(["Time","Old"]);
  });
  it("shows cell values as text with row and column headers", () => {
    const rows = [["00:13","<button>"],["02:30","SCV"]];
    const html = renderToStaticMarkup(createElement(NoteTable,{locale:"ru",rows}));
    expect(html).toContain("00:13");
    expect(html).toContain("&lt;button&gt;");
    expect(html).not.toContain("<input");
    const editor = renderToStaticMarkup(createElement(NoteTable,{locale:"en",rows,change:()=>{}}));
    expect(editor).toContain('aria-label="B2"');
    expect(editor).toContain('value="02:30"');
    expect(editor).toContain('class="lib-button add-col"');
  });
});

describe("Build import from match history", () => {
  it("uses the chosen player's race, overrides and visible timeline intervals", () => {
    const player: BuildChoice = {pid:2, name:"Rival",race:"Protoss",steps:[
      {item:"Probe",second:2,duration:9,count:1,comment:"",estimated:true},
      {item:"Gateway",second:35,duration:46,count:1,comment:""}
    ],measured:1,estimated:1,tooLong:false};
    const plan = copiedBuild(player,"Sanctuary III LE","12-06 22:33");
    expect(plan).toMatchObject({kind:"build",title:"Rival · Sanctuary III LE · 12-06 22:33",race:"Protoss",text:""});
    const html = renderToStaticMarkup(createElement(BuildTimeline, {build:plan,locale:"ru"}));
    expect(html).toContain('data-at="2" data-end="11"');
    expect(html).toContain('data-at="35" data-end="81"');
    expect(html).toContain('class="build-duration"');
    expect(html).toContain("≈0:02");
    expect(html).not.toContain("≈0:35");
    expect(html).toContain('data-item="Gateway" data-kind="building"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-label="Высота шкалы времени"');
    const edit = renderToStaticMarkup(createElement(BuildTimeline, { build:plan, locale:"en", onChange:()=>{} }));
    expect(edit).toContain('aria-label="Expand timeline vertically"');
    expect(edit).toContain('aria-label="Timeline height"');
    expect(Array.from(copiedBuild({...player,name:"界".repeat(140)},"Rainfall LE","").title)).toHaveLength(120);
  });
});
