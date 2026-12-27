/** Blind 1v1 estimate. Only command events in [0:00, 4:00] and the actual race
 * enter the trees. The imported data contains numeric splits and leaves, no
 * player records. See docs/compose/ANALYSIS.md for provenance and limitations. */
import model from "./mechanics-4m.json" with { type: "json" };
import type { PostmatchPlayer, TrackerEvent } from "./postmatch-facts.js";

const HZ = 22.4, SECONDS = 240, END = Math.round(HZ * SECONDS);
const CMD = "NNet.Game.SCmdEvent", GROUP = "NNet.Game.SControlGroupUpdateEvent";
const SELECT = "NNet.Game.SSelectionDeltaEvent", CAMERA = "NNet.Game.SCameraUpdateEvent";
// sc2readerjs always yields event headers. Selection payloads are not needed.
export const MECHANICS_EVENTS = [CMD, GROUP, CAMERA] as const;
type Race = NonNullable<PostmatchPlayer["race"]>;
type Action = { t: number; key: string; kind: "cmd" | "sel" | "group" | "jump";
  slot?: number; mode?: number; ability?: boolean };
type Stream = { actions: Action[]; camera?: { x: number; y: number } };
type Seat = Pick<PostmatchPlayer, "pid" | "team" | "human" | "race">;

function capture(stream: Stream, { gameloop: t, eventType, payload: p }: TrackerEvent) {
  if (eventType === SELECT) {
    stream.actions.push({ t, kind: "sel", key: "select" });
  } else if (eventType === CMD) {
    if (!p) throw Error("Missing command");
    const a = p.m_abil as { m_abilLink: number; m_abilCmdIndex: number } | null;
    const target = Object.keys(p.m_data ?? {})[0] ?? "none";
    const ability = a ? a.m_abilLink + "/" + a.m_abilCmdIndex : "root";
    stream.actions.push({ t, kind: "cmd", ability: !!a, key: "cmd/" + ability + "/" + target });
  } else if (eventType === GROUP) {
    const mode = p?.m_controlGroupUpdate, slot = p?.m_controlGroupIndex;
    if (typeof mode !== "number" || typeof slot !== "number") throw Error("Missing control group");
    stream.actions.push({ t, kind: "group", mode, slot, key: "grp/" + slot + "/" + mode });
  } else if (eventType === CAMERA && p?.m_target) {
    const { x, y } = p.m_target as { x: number; y: number };
    const last = stream.camera;
    // The camera is in 1/256 map units. Ignore scrolling and small adjustments.
    if (last && (x - last.x) ** 2 + (y - last.y) ** 2 >= (256 * 10) ** 2) {
      stream.actions.push({ t, kind: "jump", key: "camera" });
    }
    stream.camera = { x, y };
  }
}

function quantile(values: number[], q: number) {
  return [...values].sort((a, b) => a - b)[Math.round((values.length - 1) * q)];
}

function gaps(actions: Action[]) {
  // Include inactivity before the first and after the last action.
  let previous = 0;
  const result = actions.map(({ t }) => {
    const dt = t - previous;
    previous = t;
    return dt / HZ;
  });
  result.push((END - previous) / HZ);
  return result;
}

function features(actions: Action[], race: Race) {
  const commands = actions.filter(e => e.kind === "cmd");
  const groups = actions.filter(e => e.kind === "group");
  const abilities = commands.filter(e => e.ability);
  const active = actions.filter(e => e.kind !== "jump");
  const bins: number[] = new Array(SECONDS / 10).fill(0);
  const switches = new Set<number>();
  let different = 0, distinctCmd = 0, last: Action | undefined;
  for (const e of active) {
    bins[Math.min(bins.length - 1, Math.floor(e.t / (HZ * 10)))]++;
    if (!last || e.key !== last.key || e.t - last.t > Math.round(.7 * HZ)) {
      different++;
      if (e.kind === "cmd") distinctCmd++;
    }
    if (last && e.kind !== last.kind) switches.add(e.t);
    last = e;
  }
  let jumpCmd = 0, groupCmd = 0, jump = -Infinity, group = -Infinity;
  for (const e of actions) {
    if (e.kind === "jump") jump = e.t;
    if (e.kind === "group") group = e.t;
    if (e.kind === "cmd") {
      if (e.t - jump <= 1.25 * HZ) { jumpCmd++; jump = -Infinity; }
      if (e.t - group <= 1.25 * HZ) { groupCmd++; group = -Infinity; }
    }
  }
  const mg = gaps(active), cg = gaps(commands);
  const rate = (n: number) => n * 60 / SECONDS;
  return {
    terran: Number(race === "Terran"), protoss: Number(race === "Protoss"), zerg: Number(race === "Zerg"),
    commands: rate(commands.length), selection: rate(active.length - commands.length - groups.length),
    group: rate(groups.length), recalls: rate(groups.filter(e => e.mode === 2).length),
    distinctGroups: new Set(groups.map(e => e.slot)).size,
    jumps: rate(actions.length - active.length), jumpCmd: rate(jumpCmd), groupCmd: rate(groupCmd),
    usedAbilities: rate(abilities.length), differentAbilities: new Set(abilities.map(e => e.key)).size,
    typeChanges: rate(switches.size), spacedActions: rate(different), spacedCommands: rate(distinctCmd),
    active10: bins.filter(Boolean).length / bins.length, median10: quantile(bins, .5),
    low10: quantile(bins, .1), best10: quantile(bins, .9),
    meanCmdGap: cg.reduce((a, b) => a + b, 0) / cg.length, p90CmdGap: quantile(cg, .9),
    slowGap: quantile(mg, .9), longestGap: mg.reduce((a, b) => Math.max(a, b), 0),
    timeGaps3: mg.reduce((sum, n) => sum + Math.max(0, n - 3), 0) / SECONDS,
    transitionGaps: rate(mg.filter(v => v > 0 && v < .35).length),
    earlyRoutine: active.filter(e => e.t <= HZ * 30).length,
  };
}

function predict(input: ReturnType<typeof features>) {
  // Match the training extractor's rounding before evaluating a split.
  const values = model.features.map(k => Number(input[k as keyof typeof input].toFixed(5)));
  let prediction = model.base;
  for (const tree of model.trees) {
    let node = tree[0];
    while (node.length === 4) {
      const [column, cutoff, left, right] = node;
      node = tree[values[column] <= cutoff ? left : right];
    }
    prediction += node[0];
  }
  return prediction;
}

export type OpeningMechanics = {
  estimate: number; active_windows: number; spaced_commands: number; groups: number; camera_commands: number;
};

export function openingMechanics(players: readonly Seat[], setup: readonly TrackerEvent[],
  events: Iterable<TrackerEvent>): Map<number, OpeningMechanics> {
  const result = new Map<number, OpeningMechanics>();
  if (players.length !== 2 || players[0].pid === players[1].pid || players[0].team === players[1].team) return result;
  const streams = new Map<number, Stream & { pid: number; race: Race }>();
  for (const p of players) {
    // Command headers use user IDs, not tracker PIDs or array indices.
    const rows = setup.filter(e => e.gameloop === 0 && e.payload?.m_playerId === p.pid);
    const seat = rows[0]?.payload, uid = seat?.m_userId;
    if (!p.human || !p.race || rows.length !== 1 || seat?.m_type !== 1 || typeof uid !== "number"
        || !Number.isInteger(uid) || uid < 0 || uid >= 16 || streams.has(uid)) return result;
    streams.set(uid, { actions: [], pid: p.pid, race: p.race });
  }
  let tick = 0, seen = 0;
  for (const event of events) {
    if (!Number.isSafeInteger(event.gameloop) || event.gameloop < tick || ++seen > 100_000) return result;
    tick = event.gameloop;
    if (tick > END) break;
    const stream = event.userId == null ? undefined : streams.get(event.userId);
    if (stream) capture(stream, event);
  }
  if (tick < END - Math.floor(HZ)) return result;
  for (const { pid, race, actions } of streams.values()) {
    const x = features(actions, race);
    // Abstain on idle seats and extremely sparse input rather than predicting
    // a low rating solely because the player was absent or disconnected.
    if (x.active10 < .5 || x.spacedCommands < 2) continue;
    const estimate = Math.round(predict(x) / 100) * 100;
    if (estimate > 0 && estimate <= 10000) {
      result.set(pid, { estimate, active_windows: Math.round(x.active10 * 24),
        spaced_commands: x.spacedCommands * 4, groups: x.distinctGroups, camera_commands: x.jumpCmd * 4 });
    }
  }
  return result;
}
