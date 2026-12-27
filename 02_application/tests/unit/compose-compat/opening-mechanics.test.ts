import { describe, expect, it } from "vitest";
import { openingMechanics } from "../../../src/compose-compat/opening-mechanics.js";
import type { TrackerEvent } from "../../../src/compose-compat/postmatch-facts.js";
import model from "../../../src/compose-compat/mechanics-4m.json" with { type: "json" };

const players = [
  { pid: 8, team: 0, human: true, race: "Protoss" },
  { pid: 3, team: 1, human: true, race: "Terran" },
] as const;
const seat = (pid: number, user: number) => ({
  eventType: "NNet.Replay.Tracker.SPlayerSetupEvent", gameloop: 0,
  payload: { m_playerId: pid, m_userId: user, m_type: 1 },
});
const setup = [seat(3, 0), seat(8, 5)];

const game = (userId: number, gameloop: number, kind: string, payload = {}): TrackerEvent =>
  ({ userId, gameloop, eventType: "NNet.Game.S" + kind + "Event", payload });

function opening() {
  const events: TrackerEvent[] = [];
  for (let bin = 0; bin < 24; bin++) {
    const t = 224 * bin;
    events.push(
      game(5, t, "CameraUpdate", { m_target: { x: 2560 * (bin % 2), y: 0 } }),
      game(5, t + 5, "ControlGroupUpdate", { m_controlGroupUpdate: 2, m_controlGroupIndex: bin % 4 }),
      game(0, t + 10, "SelectionDelta"),
      game(5, t + 15, "Cmd", { m_abil: { m_abilLink: bin % 6, m_abilCmdIndex: 1 } }),
      game(0, t + 30, "Cmd"),
      game(0, t + 35, "Cmd"),
      game(5, t + 90, "Cmd"),
      game(5, t + 150, "SelectionDelta"),
      game(5, t + 180, "Cmd"),
    );
  }
  events.push(game(0, 5376, "Cmd"), game(0, 5377, "Cmd"));
  return events;
}

describe("four-minute mechanics", () => {
  it("uses validated data-only trees with no account, outcome or whole-game inputs", () => {
    expect(model.window_seconds).toBe(240);
    expect(model.features).toHaveLength(27);
    expect(model.features.join(" ")).not.toMatch(/apm|mmr|rating|outcome|name|toon|player/i);
    expect(model.trees).toHaveLength(140);
    for (const tree of model.trees) {
      expect(tree.every((node, i) => {
        if (!node.every(Number.isFinite)) return false;
        if (node.length === 1) return true;
        const [column, , left, right] = node;
        return node.length === 4 && Number.isInteger(column) && column >= 0 && column < model.features.length
          && [left, right].every(n => Number.isInteger(n) && n > i && n < tree.length);
      })).toBe(true);
    }
  });

  it("reproduces independent reference scores, using tracker PID instead of user order", () => {
    const scores = openingMechanics(players, setup, opening());
    // Unrounded baseline predictions from the offline estimator are 3688.25 and 2844.21.
    expect(scores.get(8)).toEqual({ estimate: 3700, active_windows: 24, spaced_commands: 72, groups: 4, camera_commands: 23 });
    expect(scores.get(3)).toEqual({ estimate: 2800, active_windows: 24, spaced_commands: 25, groups: 0, camera_commands: 0 });
    const changed = players.map(p => ({ ...p, replay_mmr: 7234, apm: 500, name: "hidden", result: "loss" }));
    expect(openingMechanics(changed.reverse(), setup, opening())).toEqual(scores);
  });

  it("includes the command at 4:00 and stops before decoding any subsequent fight", () => {
    const events = opening();
    function* bounded() {
      yield* events;
      throw new Error("Read past 4:00");
    }
    const exact = openingMechanics(players, setup, events.slice(0, -1));
    expect(exact.get(3)?.spaced_commands).toBe(25);
    expect(openingMechanics(players, setup, bounded())).toEqual(exact);
    expect(openingMechanics(players, setup, events.slice(0, -2)).size).toBe(0);
  });

  it("abstains for missing, conflicting or idle streams without copying the other seat's score", () => {
    for (const slots of [[seat(3, 0)], [seat(3, 5), seat(8, 5)], [...setup, seat(8, 7)], [seat(8, 16), seat(3, 0)]]) {
      expect(openingMechanics(players, slots, opening()).size).toBe(0);
    }
    expect(openingMechanics(players, setup, opening().filter(e => e.userId === 0)).size).toBe(1);
    expect(openingMechanics(players, setup, opening().filter(e => e.userId === 0)).get(8)).toBeUndefined();
    expect(openingMechanics([...players, players[0]], setup, opening()).size).toBe(0);
    expect(openingMechanics(players, setup, opening().reverse()).size).toBe(0);
  });
});
