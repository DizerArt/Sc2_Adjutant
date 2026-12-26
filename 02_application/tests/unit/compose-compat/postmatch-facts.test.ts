import { describe, expect, it } from "vitest";
import { buildPostmatchFacts, collectTrackerSetup, postmatchIcon, postmatchRoster, withMatchMetrics, targetSamples, trackerTag, type FactsInput, type TrackerEvent } from "../../../src/compose-compat/postmatch-facts.js";
import { executeCompatibility } from "../../../src/compose-compat/engine.js";

const event=(kind:string,tick:number,payload:Record<string,unknown>):TrackerEvent=>({eventType:`NNet.Replay.Tracker.${kind}`,gameloop:tick,payload});
const born=(index:number,owner:number,unit="Marine",tick=0,recycle=1)=>event("SUnitBornEvent",tick,{m_unitTagIndex:index,m_unitTagRecycle:recycle,m_unitTypeName:Buffer.from(unit),m_upkeepPlayerId:owner,m_controlPlayerId:99,m_x:10+index,m_y:20});
const died=(index:number,killer:number,tick:number,killerIndex?:number,recycle=1)=>event("SUnitDiedEvent",tick,{m_unitTagIndex:index,m_unitTagRecycle:recycle,m_killerPlayerId:killer,...(killerIndex===undefined?{}:{m_killerUnitTagIndex:killerIndex,m_killerUnitTagRecycle:1}),m_x:20,m_y:30});
const players=[{pid:3,name:"Один",team:7,color:"#aabbcc"},{pid:8,name:"Two",team:9,color:"#ccbbaa"}];
function facts(events:TrackerEvent[],change:Partial<FactsInput>={}) {return buildPostmatchFacts({elapsed:6720,gameSeconds:300,map:"Synthetic map",players,events,category:unit=>unit==="SCV"?"worker":unit==="Marine"||unit==="Marauder"?"army":"unknown",...change}) as any;}
const fullTag=(index:number,recycle=1)=>index*262144+recycle;
const values=(minerals:number,gas:number)=>Object.fromEntries(["Minerals","Vespene"].flatMap((r,i)=>["Army","Economy","Technology"].map((c,j)=>[`m_scoreValue${r}Lost${c}`,j===0?(i?gas:minerals):0])));

describe("portable postmatch tracker facts",()=>{
  it("preserves four FFA teams and enemy attribution instead of collapsing them to two sides",()=>{
    const roster=Array.from({length:4},(_,i)=>({pid:i+1,name:`Player${i+1}`,team:10+i*3,color:null}));
    const result=facts([...roster.map(p=>born(p.pid,p.pid)),died(3,4,100,4),died(1,2,200,2)],{players:roster});
    expect(result.teams.map((t:any)=>t.label)).toEqual(["Player1","Player2","Player3","Player4"]);
    expect(result.players.map((p:any)=>p.team)).toEqual([0,1,2,3]);
    expect(result.events.map((e:any)=>[e.owner_pid,e.team,e.killer_pid])).toEqual([[3,2,4],[1,0,2]]);
    expect(result.story.events.find((e:any)=>e.tag===fullTag(4))).toMatchObject({owner_pid:4,team:3});
  });
  it("keeps all eight 4v4 owners and excludes allied kills from loss candidates",()=>{
    const roster=Array.from({length:8},(_,i)=>({pid:i+1,name:`Player${i+1}`,team:i<4?7:9,color:null}));
    const result=facts([...roster.map(p=>born(p.pid,p.pid)),died(1,2,100,2),died(3,8,200,8),died(7,4,300,4)],{players:roster});
    expect(result.players).toHaveLength(8);expect(result.teams).toHaveLength(2);
    expect(result.events.map((e:any)=>[e.owner_pid,e.team])).toEqual([[3,0],[7,1]]);
  });
  it("filters the protocol's skipped-payload events without confusing them for setup records",()=>{
    const setup=event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:3});
    expect(collectTrackerSetup([setup,{eventType:"NNet.Replay.Tracker.SUnitBornEvent",gameloop:0,payload:null}])).toEqual([setup]);
    expect(()=>collectTrackerSetup(Array.from({length:129},()=>setup))).toThrow(/Too many tracker player setup/);
  });
  it("uses real target snapshots only, ignoring ground orders, neutral resources and duplicates",()=>{
    const target = { m_snapshotUpkeepPlayerId:3,m_tag:fullTag(3),m_snapshotPoint:{x:40960,y:51200} };
    const cmd=(m_data:unknown)=>({eventType:"NNet.Game.SCmdEvent",gameloop:30,payload:{m_data}});
    const samples=targetSamples([cmd({TargetPoint:target}),cmd({TargetUnit:target}),cmd({TargetUnit:target}),
      cmd({TargetUnit:{...target,m_snapshotUpkeepPlayerId:0}}),
      {eventType:"NNet.Game.SCmdUpdateTargetUnitEvent",gameloop:40,payload:{m_target:target}}],100,players);
    expect(samples).toEqual([30,40].map(tick=>({tick,owner_pid:3,tag:fullTag(3),x:10,y:12.5})));
  });
  it("keeps local balances and fixed-point supply separate from cumulative resource losses",()=>{
    const result=facts([event("SPlayerStatsEvent",10,{m_playerId:3,m_stats:{...values(100,50),m_scoreValueMineralsCurrent:144,
      m_scoreValueVespeneCurrent:116,m_scoreValueFoodUsed:299008,m_scoreValueFoodMade:380928}})]);
    expect(result.economy[0]).toMatchObject({minerals:144,gas:116,used:299008,cap:380928,gas_rate:null});
    expect(result.resource_timeline[0]).toMatchObject({minerals:100,gas:50});
  });
  it("uses only bundled icon identities and aliases, preserving unknown labels as text",()=>{
    expect(postmatchIcon("Marine")).toBe("MARINE");
    expect(postmatchIcon("SiegeTankSieged")).toBe("SIEGETANK");
    expect(postmatchIcon("ModdedUnseenUnit")).toBeNull();
    expect(postmatchIcon("../../private")).toBeNull();
  });
  it("keeps full safe-integer tags and rejects malformed identity components",()=>{
    expect(trackerTag({m_unitTagIndex:20000,m_unitTagRecycle:17})).toBe(5_242_880_017);
    expect(trackerTag({m_unitTagIndex:2,m_unitTagRecycle:262144})).toBeNull();
    expect(trackerTag({m_unitTagIndex:-1,m_unitTagRecycle:1})).toBeNull();
  });
  it("joins noncontiguous authoritative PIDs through working-set and lobby slots",()=>{
    const details={m_playerList:[{m_name:Buffer.from("One"),m_workingSetSlotId:14,m_teamId:0,m_color:{m_r:12,m_g:34,m_b:56}},{m_name:"Observer",m_observe:2},{m_name:"Two",m_workingSetSlotId:4,m_teamId:1}]};
    const init={m_syncLobbyState:{m_lobbyState:{m_slots:[{m_workingSetSlotId:4,m_userId:7},{m_workingSetSlotId:14,m_userId:2}]}}};
    const setup=[event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:8,m_userId:7}),event("SPlayerSetupEvent",0,{m_slotId:1,m_playerId:3,m_userId:2})];
    expect(postmatchRoster(details,init,setup)).toEqual([{pid:3,name:"One",team:0,color:"#0c2238"},{pid:8,name:"Two",team:1,color:null}]);
    expect(()=>postmatchRoster(details,init,[])).toThrow(/authoritative tracker PID/);
    expect(()=>postmatchRoster(details,init,[...setup,event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:4,m_userId:7})])).toThrow(/Conflicting/);
  });
  it("joins explicit tracker slots if the optional lobby has no usable slot IDs",()=>{
    const details={m_playerList:[{m_name:"Alpha",m_workingSetSlotId:2,m_teamId:0},{m_name:"Bravo",m_workingSetSlotId:0,m_teamId:1}]};
    const setup=[event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:6}),event("SPlayerSetupEvent",0,{m_slotId:2,m_playerId:3})];
    const lobby=(slots:unknown[])=>({m_syncLobbyState:{m_lobbyState:{m_slots:slots}}});
    expect(postmatchRoster(details,lobby([{m_workingSetSlotId:null}]),setup).map(p=>p.pid)).toEqual([3,6]);
    expect(()=>postmatchRoster(details,lobby([{m_workingSetSlotId:0}]),setup)).toThrow(/ambiguous/);
    expect(()=>postmatchRoster(details,{},setup.slice(0,1))).toThrow(/authoritative/);
  });
  it("matches the sole remaining setup by elimination but rejects several possibilities",()=>{
    const pair=(a:number,b:number)=>({m_playerList:[{m_name:"Alpha",m_workingSetSlotId:a,m_teamId:0},{m_name:"Bravo",m_workingSetSlotId:b,m_teamId:1}]});
    const setup=[event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:6}),event("SPlayerSetupEvent",0,{m_slotId:1,m_playerId:3})];
    expect(postmatchRoster(pair(14,0),{},setup).map(p=>p.pid)).toEqual([3,6]);
    expect(()=>postmatchRoster(pair(14,15),{},setup)).toThrow(/authoritative/);
    expect(()=>postmatchRoster(pair(0,0),{},setup)).toThrow(/Duplicate/);
  });
  it("joins two remapped tournament slots only with complete and consistent metadata",()=>{
    const setup=[event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:1,m_userId:2}),event("SPlayerSetupEvent",0,{m_slotId:1,m_playerId:2,m_userId:3})];
    const first={m_name:"A",m_workingSetSlotId:2,m_teamId:1,m_control:2,m_race:"Terran",m_result:2};
    const second={m_name:"B",m_workingSetSlotId:14,m_teamId:0,m_control:2,m_race:"Zerg",m_result:1};
    const details={m_playerList:[second,first]};
    const winner={PlayerID:2,AssignedRace:"Zerg",Result:"Win"};
    const loser={PlayerID:1,AssignedRace:"Terr",Result:"Loss"};
    const meta={Players:[loser,winner]};
    expect(postmatchRoster(details,{},setup,meta).map(p=>p.pid)).toEqual([2,1]);
    for (const bad of [undefined, {Players:[winner]}, {Players:[winner,{...loser,PlayerID:2}]},
      {Players:[winner,{...loser,PlayerID:5}]}, {Players:[winner,{...loser,AssignedRace:"Prot"}]},
      {Players:[winner,{...loser,Result:"Win"}]}]) {
      expect(()=>postmatchRoster(details,{},setup,bad)).toThrow(/authoritative/);
    }
    expect(()=>postmatchRoster(details,{m_syncLobbyState:{m_lobbyState:{m_slots:[{m_workingSetSlotId:2}]}}},setup,meta)).toThrow(/ambiguous/);
  });
  it("uses both starting bases and twelve individual workers for older observer games",()=>{
    const setup=[event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:1}),event("SPlayerSetupEvent",0,{m_slotId:1,m_playerId:2})];
    const details={m_playerList:[
      {m_name:"Alpha",m_workingSetSlotId:1,m_teamId:1,m_control:2,m_race:"Terran",m_result:1},
      {m_name:"Bravo",m_workingSetSlotId:9,m_teamId:0,m_control:2,m_race:"Zerg",m_result:2}]};
    const side=(pid:number,base:string,worker:string)=>[base,...Array(12).fill(worker)].map((unit,i)=>
      event("SUnitBornEvent",0,{m_unitTagIndex:pid*100+i,m_unitTagRecycle:1,m_controlPlayerId:pid,m_upkeepPlayerId:pid,m_unitTypeName:unit}));
    const zerg=side(2,"Hatchery","Drone"),terran=side(1,"CommandCenter","SCV");
    const start=()=>[...zerg,...terran];
    const results={Players:[{PlayerID:2,Result:"Loss"},{PlayerID:1,Result:"Win"}]};
    expect(postmatchRoster(details,{},setup,undefined,start).map(p=>p.pid)).toEqual([1,2]);
    expect(postmatchRoster(details,{},setup,results,start).map(p=>p.pid)).toEqual([1,2]);
    const conflict={Players:[{PlayerID:2,Result:"Win"},{PlayerID:1,Result:"Loss"}]};
    expect(()=>postmatchRoster(details,{},setup,conflict,start)).toThrow(/authoritative/);
    const missing={m_playerList:details.m_playerList.map(p=>({...p,m_workingSetSlotId:null}))};
    expect(postmatchRoster(missing,{},setup,results,start).map(p=>p.pid)).toEqual([1,2]);
    for (const bad of [start().slice(1),[...zerg,...terran.slice(0,12),terran[2]]]) {
      expect(()=>postmatchRoster(missing,{},setup,results,()=>bad)).toThrow(/Duplicate/);
    }
    const mirror={m_playerList:details.m_playerList.map(p=>({...p,m_race:"Terran"}))};
    const tt=()=>[...terran,...side(2,"CommandCenter","SCV")];
    expect(()=>postmatchRoster(mirror,{},setup,undefined,tt)).toThrow(/authoritative/);
    expect(postmatchRoster(mirror,{},setup,results,tt).map(p=>p.pid)).toEqual([1,2]);
  });
  it.each([["테란","프로토스"],["人类","星灵"],["Терраны","Протоссы"],["Terranie","Protosi"]])(
    "normalizes localized races before resolving tournament seats (%s, %s)", (one, two) => {
      const setup = [event("SPlayerSetupEvent",0,{m_slotId:0,m_playerId:1}),event("SPlayerSetupEvent",0,{m_slotId:1,m_playerId:2})];
      const details = {m_playerList:[
        {m_name:"A",m_workingSetSlotId:3,m_teamId:1,m_control:2,m_race:Buffer.from(one),m_result:1},
        {m_name:"B",m_workingSetSlotId:15,m_teamId:0,m_control:2,m_race:two,m_result:2},
      ]};
      const meta = {Players:[{PlayerID:2,AssignedRace:"Prot",Result:"Loss"},{PlayerID:1,AssignedRace:"Terr",Result:"Win"}]};
      expect(postmatchRoster(details,{},setup,meta).map(p=>[p.pid,p.race])).toEqual([[1,"Terran"],[2,"Protoss"]]);
    });
  it("uses the complete Blizzard result join when an observer's working slot overlaps another PID", () => {
    const setup = [event("SPlayerSetupEvent", 0, {m_slotId:0, m_playerId:1, m_userId:1}),
      event("SPlayerSetupEvent", 0, {m_slotId:1, m_playerId:2, m_userId:3})];
    const details = {m_playerList:[
      {m_name:"Terran", m_workingSetSlotId:1, m_teamId:1, m_control:2, m_race:"Terran", m_result:2},
      {m_name:"Zerg", m_workingSetSlotId:3, m_teamId:0, m_control:2, m_race:"Zerg", m_result:1}
    ]};
    const meta = {Players:[{PlayerID:2, APM:443, AssignedRace:"Zerg", Result:"Win"},
      {PlayerID:1, APM:307, AssignedRace:"Terr", Result:"Loss"}]};
    expect(withMatchMetrics(postmatchRoster(details, {}, setup, meta), meta)
      .map(p => [p.pid, p.race, p.result, p.apm])).toEqual([[1,"Terran","loss",307],[2,"Zerg","win",443]]);
  });
  it("uses upkeep owner, preserves construction/morph/owner chronology, and never later identity",()=>{
    const init={...born(1,3),eventType:"NNet.Replay.Tracker.SUnitInitEvent"};
    const result=facts([init,born(2,8),event("SUnitDoneEvent",100,{m_unitTagIndex:1,m_unitTagRecycle:1}),event("SUnitTypeChangeEvent",200,{m_unitTagIndex:1,m_unitTagRecycle:1,m_unitTypeName:"Marauder"}),died(1,8,300,2),born(1,8,"SCV",400,2)]);
    expect(result.story.events.map((e:any)=>[e.kind,e.unit,e.ready,e.owner_pid])).toEqual([["spawn","Marine",false,3],["spawn","Marine",true,8],["ready","Marine",true,3],["type","Marauder",true,3],["death","Marauder",true,3],["spawn","SCV",true,8]]);
    expect(result.events[0]).toMatchObject({unit:"Marauder",owner_pid:3,team:0,tag:fullTag(1),killer_tag:fullTag(2),killer_pid:8});
    expect(result.events[0].unit).not.toBe("SCV");
    const changed=facts([born(1,3),born(2,8),event("SUnitOwnerChangeEvent",100,{m_unitTagIndex:1,m_unitTagRecycle:1,m_upkeepPlayerId:8,m_controlPlayerId:3}),died(1,8,200,2)]);
    expect(changed.events).toEqual([]);expect(changed.excluded).toBe(1);
    expect(changed.story.events.find((e:any)=>e.kind==="owner")).toMatchObject({previous_owner_pid:3,owner_pid:8,team:1,position_epoch:1});
  });
  it("joins only bounded Blizzard metrics to the matching tracker PID, with zero and missing APM distinct", () => {
    const roster = [{...players[0], race:"Terran" as const, result:"loss" as const},players[1]];
    const data = withMatchMetrics(roster, {Players:[
      {PlayerID:8, APM:0, MMR:-1}, {PlayerID:3, APM:167, MMR:4175, Result:"Loss", AssignedRace:"Terr", private:"other"},
    ]});
    expect(data).toEqual([{...roster[0],apm:167,replay_mmr:4175}, {...roster[1],apm:0}]);
    for (const bad of [null, {}, {Players:[{APM:120}]}, {Players:[{PlayerID:3, APM:"250", MMR:123456}]},
      {Players:[{PlayerID:3, APM:25}, {PlayerID:3, APM:33}]}, {Players:[{PlayerID:3,AssignedRace:"Zerg",APM:65}]},
      {Players:[{PlayerID:3,Result:"Win",APM:100}]}]) {
      expect(withMatchMetrics(roster,bad)).toEqual(roster);
    }
    const cpu = [{...players[0],human:false}];
    expect(withMatchMetrics(cpu,{Players:[{PlayerID:3,APM:345,MMR:4000}]})).toEqual(cpu);
  });
  it("keeps the last complete individual resource totals separate from team losses", () => {
    const score: Record<string,number> = {};
    for (const type of ["Lost","Killed"]) for (const resource of ["Minerals","Vespene"])
      for (const category of ["Army","Economy","Technology"]) score["m_scoreValue"+resource+type+category] = 50;
    score.m_scoreValueMineralsLostTechnology = -150;
    const result = facts([event("SPlayerStatsEvent",100,{m_playerId:3,m_stats:score}),
      event("SPlayerStatsEvent",200,{m_playerId:3,m_stats:{}})]);
    expect(result.economy).toMatchObject([
      {tick:100, pid:3, lost_minerals:100, lost_gas:150},
      {tick:200, pid:3, lost_minerals:null, lost_gas:null},
    ]);
    expect(result.players[0].trade).toEqual({tick:100,destroyed:300,lost:250});
    expect(result.players[1]).not.toHaveProperty("trade");
  });
  it("recognises Sentry copies by creation ability and keeps real units with reused indices", () => {
    const phoenix = (index: number, ability: string, tick = 2, recycle = 1) => {
      const row = born(index, 3, "Phoenix", tick, recycle);
      return { ...row, payload: { ...row.payload, m_creatorAbilityName: Buffer.from(ability) } };
    };
    const result = facts([
      phoenix(3, "HallucinationPhoenix"), phoenix(4, "StargateTrain"),
      event("SUnitPositionsEvent", 4, {m_firstUnitIndex:2, m_items:[1, 23, 24]}),
      event("SUnitTypeChangeEvent", 6, {m_unitTagIndex:3, m_unitTagRecycle:1, m_unitTypeName:"Phoenix"}),
      died(3, 8, 8), died(4, 8, 9), phoenix(3, "StargateTrain", 10, 2), died(3, 8, 11, undefined, 2),
    ], { category: () => "army" });
    expect(result.story.tracker_revision).toBe(7);
    expect(result.story.events.filter((e: any) => e.hallucination).map((e: any) => [e.kind, e.category]))
      .toEqual([["spawn", "other"], ["type", "other"], ["death", "other"]]);
    expect(result.story.movement.samples[0]).toMatchObject({tag:fullTag(3), hallucination:true});
    expect(result.events.map((e: any) => e.tag)).toEqual([fullTag(4), fullTag(3, 2)]);
    expect(result.excluded).toBe(1);
  });

  it("only credits already observed enemy killer units, including posthumous projectiles",()=>{
    const result=facts([born(1,3),born(2,8),died(2,3,100,1),died(1,8,100,2),born(3,3,"Marine",200),died(3,8,300,4),born(4,8,"Marine",400)]);
    expect(result.events[1].killer_tag).toBe(fullTag(2));
    expect(result.events[2].killer_tag).toBeNull();
    const unknown=facts([born(1,3),died(1,8,100)]);expect(unknown.events[0].killer_tag).toBeNull();
  });
  it("excludes friendly, neutral, unknown-killer and temporary deaths without inventing combat verification",()=>{
    const result=facts([born(1,3,"MULE"),born(2,3),born(3,0),born(4,3),died(1,8,10),died(2,3,20),died(3,8,30),died(4,0,40)]);
    expect(result.events).toEqual([]);expect(result.excluded).toBe(4);
    expect(result.policy).toBe("enemy_kill_candidates_not_verified_combat_losses");
    expect(result.story.events.filter((e:any)=>e.unit==="MULE").map((e:any)=>e.kind)).toEqual(["spawn","death"]);
  });
  it("decodes cumulative position triples and breaks continuity after a jump, owner change or recycled identity",()=>{
    const result=facts([born(100,3),born(102,8,"SCV"),event("SUnitPositionsEvent",10,{m_firstUnitIndex:99,m_items:[1,111,20,2,113,20]}),event("SUnitPositionsEvent",20,{m_firstUnitIndex:99,m_items:[1,300,400]}),event("SUnitOwnerChangeEvent",30,{m_unitTagIndex:100,m_unitTagRecycle:1,m_upkeepPlayerId:8}),event("SUnitPositionsEvent",40,{m_firstUnitIndex:99,m_items:[1,301,401]}),died(100,3,50),born(100,3,"Marine",60,2),event("SUnitPositionsEvent",70,{m_firstUnitIndex:99,m_items:[1,110,20]})]);
    const samples=result.story.movement.samples;
    expect(samples[0]).toMatchObject({tag:fullTag(100),x:111,can_connect:true});
    expect(samples[1]).toMatchObject({tag:fullTag(102),x:113,category:"worker"});
    expect(samples[2]).toMatchObject({can_connect:false,position_epoch:1});
    expect(samples[3]).toMatchObject({can_connect:false,position_epoch:2});
    expect(samples[4].tag).toBe(fullTag(100,2));
    expect(result.story.movement).toMatchObject({fresh_ticks:240,max_connect_ticks:480,max_connect_distance:16,cargo:"not_observed_by_tracker_no_route_inference"});
  });
  it("keeps deposits and unknown player units, drops control beacons, and retires a reused index",()=>{
    const result=facts([born(1,3,"BeaconArmy"),born(2,0,"RichMineralField"),born(9,0,"SpacePlatformGeyser"),born(3,3,"NewUnit"),
      event("SUnitPositionsEvent",10,{m_firstUnitIndex:0,m_items:[3,24,31]}),born(3,8,"SCV",20,2)]);
    expect(result.story.deposits).toEqual([{kind:"minerals",x:12,y:20},{kind:"gas",x:19,y:20}]);
    expect(result.story.events.map((e:any)=>[e.kind,e.tag])).toEqual([["spawn",fullTag(3)],["retire",fullTag(3)],["spawn",fullTag(3,2)]]);
    expect(result.story.movement.samples[0]).toMatchObject({tag:fullTag(3),x:24,y:31});
    expect(result.events).toEqual([]);
  });
  it("keeps malformed movement unavailable rather than filling gaps with fabricated routes",()=>{
    const result=facts([born(1,3),event("SUnitPositionsEvent",10,{m_firstUnitIndex:0,m_items:[1,20]})]);
    expect(result.story.movement.status).toBe("unavailable");expect(result.story.movement.samples).toEqual([]);
    expect(result.map_background.status).toBe("unavailable");expect(result.map_background.reason).toMatch(/схема/);
  });
  it("keeps army losses after negative cancellation adjustments in other categories", () => {
    const result = facts([
      event("SPlayerStatsEvent", 10, { m_playerId: 3, m_stats: { ...values(0, 0), m_scoreValueMineralsLostEconomy: -69 } }),
      event("SPlayerStatsEvent", 20, { m_playerId: 3, m_stats: {
        ...values(425, 25), m_scoreValueMineralsLostEconomy: -138, m_scoreValueMineralsLostTechnology: -107,
        m_scoreValueVespeneLostEconomy: -25,
      }}),
      event("SPlayerStatsEvent", 30, { m_playerId: 3, m_stats: {
        ...values(425, 25), m_scoreValueMineralsLostEconomy: 50, m_scoreValueVespeneLostTechnology: 25,
      }}),
    ]);
    expect(result.resource_timeline.map((s: any) => [s.minerals, s.gas])).toEqual([[0, 0], [425, 25], [475, 50]]);
  });
  it("preserves the known currency when a teammate's other resource is missing or malformed", () => {
    const allied = [...players, { pid: 5, name: "Ally", team: 7, color: null }];
    const result = facts([
      event("SPlayerStatsEvent", 10, { m_playerId: 3, m_stats: values(100, 25) }),
      event("SPlayerStatsEvent", 10, { m_playerId: 5, m_stats: { ...values(40, 15), m_scoreValueVespeneLostArmy: undefined } }),
      event("SPlayerStatsEvent", 20, { m_playerId: 5, m_stats: { ...values(40, 15), m_scoreValueMineralsLostArmy: 12.5 } }),
      event("SPlayerStatsEvent", 30, { m_playerId: 5, m_stats: values(40, 15) }),
    ], { players: allied });
    expect(result.resource_timeline.map((s: any) => [s.minerals, s.gas])).toEqual([[null, null], [140, null], [null, 40], [140, 40]]);
  });
  it("sums only actual complete PlayerStats losses for every allied member and preserves unknown resources",()=>{
    const allied=[...players,{pid:5,name:"Ally",team:7,color:null}];
    const result=facts([event("SPlayerStatsEvent",10,{m_playerId:3,m_stats:values(100,25)}),event("SPlayerStatsEvent",20,{m_playerId:8,m_stats:{m_scoreValueMineralsLostArmy:0}}),event("SPlayerStatsEvent",30,{m_playerId:5,m_stats:values(40,15)}),event("SPlayerStatsEvent",40,{m_playerId:8,m_stats:values(80,50)})],{players:allied});
    expect(result.resource_timeline.map((s:any)=>[s.tick,s.team,s.minerals,s.gas])).toEqual([[10,0,null,null],[20,1,null,null],[30,0,140,40],[40,1,80,50]]);
    expect(result.resource_timeline[2].at).toBeCloseTo(30/6720*result.timeline_seconds);
    expect(result.resource_basis).toMatch(/no interpolation/);
  });
  it("enforces ordered times, eligible game length and bounded browser event payloads",()=>{
    expect(facts([],{gameSeconds:70}).game_seconds).toBe(70);
    expect(()=>facts([],{gameSeconds:0})).toThrow(/supported clock/);
    expect(()=>facts([born(1,3,"Marine",100),born(2,8,"Marine",50)])).toThrow(/ordered/);
    expect(()=>facts([born(1,3,"Marine",7000)])).toThrow(/ordered/);
    expect(()=>facts(Array.from({length:25001},(_,i)=>died(i,8,0)))).toThrow(/Too many deaths/);
    expect(()=>facts([],{duration:2})).toThrow(/duration/);
    expect(()=>facts([],{players:[]})).toThrow(/identified players/);
    const solo=facts([born(1,3)],{players:[players[0]]});
    expect(solo.teams).toHaveLength(1);
    expect(solo.events).toHaveLength(0);
  });
  it("routes postMatchFacts separately from domain snapshot commands and rejects unsupported source paths",async()=>{
    await expect(executeCompatibility("postMatchFacts",{})).rejects.toThrow(/Missing replay path/);
    await expect(executeCompatibility("postMatchFacts",{replayPath:"relative.SC2Replay"})).rejects.toThrow(/absolute local/);
  });
});
