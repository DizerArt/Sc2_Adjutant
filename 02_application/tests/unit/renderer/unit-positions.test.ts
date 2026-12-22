import { describe, expect, it } from "vitest";
import { decodePositions, interpolate, shortSegment } from "../../../src/renderer/analysis/positions.js";
import { diameter } from "../../../src/renderer/analysis/map-sprites.js";
import type { Unit } from "../../../src/renderer/analysis/replay.js";
import { positionStream } from "./position-fixture.js";
import { positionHeader } from "../../../src/compose-compat/postmatch-facts.js";

const actor: Unit = {
  tick: 0, tag: 0xf0000001, pid:1, team:0, name:"SCV", ready:true,
  category:"worker", x:10, y:20, observed:0,
};
const packed = (x: number, y: number) => ((x * 128) | ((y * 128) << 16)) >>> 0;
const missing = 0xffffffff;
function stream(rows: number[], duration = 100) {
  return positionStream(actor.tag, rows, duration, 81);
}
describe("SC2 map observations", () => {
  it("uses the recording's binary and data builds and validates header shape", () => {
    const header = {m_version:{m_baseBuild:12345, m_build:67890},m_elapsedGameLoops:20,
      m_ngdpRootKey:{m_data:new Uint8Array(16).fill(0xfe)}};
    expect(positionHeader(header)).toEqual({build:12345, version:"FE".repeat(16),duration:20});
    expect(() => positionHeader({...header,m_ngdpRootKey:{m_data:new Uint8Array(15)}})).toThrow();
    expect(() => positionHeader({...header,m_version:{m_baseBuild:"../other"}})).toThrow();
  });
  it("indexes unsigned tags, preserves standstill endpoints and seeks deterministically", () => {
    const data = decodePositions(stream([0,packed(20,25), 72,packed(20,25), 73,packed(20.25,24.875),
      74,packed(20.5,24.75),75,packed(20.75,24.625),76,packed(21,24.5),77,packed(21.125,24),80,packed(21.125,24)]),100);
    const p = (t: number) => data.locate(actor,t);
    expect(data.count).toBe(1);
    expect(data.lastTick).toBe(80);
    expect(p(98)).toMatchObject({observed:80,x:21.125});
    expect(data.locate({...actor,observed:91},98)).toBeUndefined();
    expect(p(72)).toMatchObject({x:20,y:25,source:"sc2"});
    const before = p(74.5);
    expect(before).toMatchObject({x:20.625, y:24.6875,observed:74});
    expect(p(30)).toMatchObject({x:20,y:25,observed:30});
    expect(p(80)).toMatchObject({x:21.125,y:24});
    expect(p(74.5)).toEqual(before);
    expect(data.locate({...actor,tag:actor.tag+1},80)).toBeUndefined();
  });
  it("breaks paths across cargo, blink and missing samples, without early spawns", () => {
    const data=decodePositions(stream([4,packed(1,2),7,packed(1,2),8,missing,20,packed(35,8),21,packed(35,8),22,packed(43,8),59,packed(43,8),60,packed(44,8)]),100);
    expect(data.locate(actor,3)).toBeUndefined();
    expect(data.locate(actor,7)?.x).toBe(1);
    expect(data.locate(actor,8)).toMatchObject({x:null,y:null});
    expect(data.locate(actor,19)?.x).toBeNull();
    expect(data.locate(actor,21.95)?.x).toBe(35);
    expect(data.locate(actor,22)?.x).toBe(43);
    expect(data.locate(actor,59)?.x).toBe(43);
  });
  it("decodes the signed deltas and absolute jumps emitted by the native encoder", () => {
    const bytes = new Uint8Array(24+30);
    bytes.set(new Uint8Array(stream([0,0,1,1,2,2,3,3])).slice(0,24));
    bytes.set([0,0,0,0,0,130,0,14,0,1,128,127,
      0,2,0,0,0,180,0,141,0,0,3,0,0,0,255,255,255,255],24);
    const data=decodePositions(bytes.buffer,100);
    expect(data.locate(actor,1)).toMatchObject({x:2/128,y:141/128});
    expect(data.locate(actor,2)).toMatchObject({x:180/128,y:141/128});
    expect(data.locate(actor,3)?.x).toBeNull();
    bytes[24]=1;
    expect(()=>decodePositions(bytes.buffer,100)).toThrow();
    bytes[24]=0;
    bytes[29]=0;
    expect(()=>decodePositions(bytes.buffer,100)).toThrow();
  });
  it("rejects a wrong duration, duplicate timestamps, invalid tables and truncated payloads", () => {
    const a=stream([0,0,4,0]);
    expect(()=>decodePositions(a,99)).toThrow();
    expect(()=>decodePositions(a.slice(0,-8),100)).toThrow();
    expect(()=>decodePositions(stream([4,0,4,0]),100)).toThrow();
    expect(()=>decodePositions(stream([101,0]),100)).toThrow();
    expect(()=>decodePositions(stream([0,0,2,1]),100)).toThrow();
    expect(()=>decodePositions(new ArrayBuffer(16),100)).toThrow();
    expect(()=>decodePositions(stream([1, 0xffff0000]),100)).toThrow();
    expect(()=>decodePositions(stream([1, 0x0000ffff]),100)).toThrow();
  });
  it("keeps sparse estimates local and distinguishes them from fresh observations", () => {
    const sample={x:22,y:16,tick:240};
    const to=shortSegment(actor,sample,22.4,true);
    expect(interpolate(actor,to,120)).toMatchObject({x:16,y:18,observed:0,source:"estimate"});
    expect(interpolate(actor,to,245)).toBe(actor);
    expect(shortSegment(actor,sample,22.4,false)).toBeUndefined();
    expect(shortSegment(actor,{...sample,tick:480},22.4,true)).toBeUndefined();
    expect(shortSegment(actor,{...sample,tick:2},22.4,true)).toBeUndefined();
    expect(shortSegment({...actor,name:"SiegeTankSieged"},sample,22.4,true)).toBeUndefined();
    expect(shortSegment({...actor,category:"building"},sample,22.4,true)).toBeUndefined();
    expect(shortSegment({...actor,ready:false},sample,22.4,true)).toBeUndefined();
  });
  it("scales a worker, depot, barracks and command centre by footprint", () => {
    const sizes=["SCV","SupplyDepot","Barracks","OrbitalCommand"].map((name,i) =>
      diameter({...actor,name,category:i===0?"worker":"building"},30));
    expect(sizes[0]).toBeLessThan(sizes[1]);
    expect(sizes[1]).toBeLessThan(sizes[2]);
    expect(sizes[2]).toBeLessThan(sizes[3]);
    expect(sizes[3]).toBeGreaterThan(sizes[0]*4);
  });
});
