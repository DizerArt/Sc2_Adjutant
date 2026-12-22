import { describe, expect, it, vi } from "vitest";
import { createTauriBridge } from "../../../src/renderer/platform/tauri-bridge.js";
import { containsFeedbackSecret, feedbackReceipt, type FeedbackRequest } from "../../../src/shared/ipc/feedback.js";
import { uiText } from "../../../src/renderer/messages.js";
import {
  coachFeedbackMessage, coachReport, estimateDifference, initialVote, type CoachVote,
} from "../../../src/renderer/analysis/coach-feedback.js";
import type { CoachRun, ReplayData } from "../../../src/shared/ipc/analysis.js";

describe("feedback", () => {
  it("only sends the report on explicit submission, with no app settings or URL", async () => {
    const invoke = vi.fn(async () => null as never);
    const bridge = createTauriBridge({ invoke, listen: async () => () => {} });
    const data: FeedbackRequest = {
      requestId: "ca06d211-10f6-4115-b90a-837c7f8a28df", category: "idea",
      section: "notes", language: "de", message: "Tabelle sortieren", contact: "",
    };
    expect(invoke).not.toHaveBeenCalled();
    await bridge.feedback!.status();
    expect(invoke.mock.calls).toEqual([["feedbackStatus", null]]);
    await bridge.feedback!.send(data);
    expect(invoke).toHaveBeenLastCalledWith("sendFeedback", data);
    expect(feedbackReceipt(data.requestId)).toBe("FB-CA06D21110F6");
  });

  it("recognizes common accidental credential pastes in messages and contact fields", () => {
    for (const token of ["sk-or-example-123456789012345", "AIza" + "0".repeat(26), "sk-ant-" + "0".repeat(45),
      "https://discord.com/api/webhooks/000/xxx", "Bearer 0123456789ab", "github_pat_" + "x".repeat(23)])
      expect(containsFeedbackSecret("Test\n" + token)).toBe(true);
    for (const text of ["Не работает API", "I play Zerg", "@player", "Rückmeldung", "test@example.org"])
      expect(containsFeedbackSecret(text)).toBe(false);
  });

  it("only requests a picker on demand and keeps the selected replay separate from sending", async () => {
    const invoke = vi.fn(async () => null as never);
    const { feedback } = createTauriBridge({ invoke, listen: async () => () => {} });
    await feedback!.chooseReplay();
    await feedback!.chooseReplay("local-id");
    await feedback!.discardReplay("ticket");
    expect(invoke.mock.calls).toEqual([
      ["chooseFeedbackReplay", null], ["chooseFeedbackReplay", "local-id"], ["discardFeedbackReplay", "ticket"],
    ]);
  });

  it("describes both manual and private submission in all three languages", () => {
    for (const lang of ["en", "ru", "de"] as const) {
      expect(uiText(lang, "feedbackPrivacy")).toContain("Discord");
      expect(uiText(lang, "feedbackManual")).toContain("Discord");
      expect(uiText(lang, "feedbackSubmit")).not.toEqual(uiText(lang, "feedbackCopy"));
      expect(uiText(lang, "coachFeedbackHint")).toMatch(/replay|реплей/i);
      expect(uiText(lang, "feedbackReplayPrivacy")).toMatch(/MMR/);
      expect(uiText(lang, "feedbackReplayConsent")).toContain("Discord");
      expect(uiText(lang, "analysisInspiration")).toContain("starcraft2.ai");
      expect(uiText(lang, "analysisInspiration")).toContain("Adjutant Analyse");
    }
  });
});

describe("feedback for a saved review", () => {
  const game: Pick<ReplayData, "id" | "players" | "patch" | "game_seconds"> = {
    id: "local-file-digest", patch: "5.0.15", game_seconds: 900,
    players: [
      { pid: 1, team: 1, race: "Zerg", color: null, replay_mmr: 5321, name: "Opponent" },
      { pid: 2, team: 2, race: "Terran", color: null, replay_mmr: 4751, name: "PrivateTag" },
    ],
  };
  const run: CoachRun = {
    id: "local-run", model: "openrouter:vendor/version-2:free", skill: "v2.5", saved: true,
    createdAt: "test", usage: null, positionSummary: true,
    review: {
      summary: "Private review", advice: [], drill: "Private drill",
      player_levels: {
        season: 69, format: "1v1", region: "EU", players: [
          { pid: 1, role: "opponent", evidence: "hidden", uncertainty: "", estimate: 5000,
            band: { low: 4500, high: 5500, confidence: "low", league: "master" } },
          { pid: 2, role: "you", evidence: "hidden", uncertainty: "", estimate: 4401,
            band: { low: 3830, high: 5030, confidence: "low", league: "diamond" } },
        ],
      },
    },
  };
  const vote: CoachVote = { ...initialVote, rating: "missed", areas: ["scouting", "opening"] };
  const selected = coachReport(run, game, 2, "ru", 413);

  it("sends a stable allowlist without time or rating difference by default", () => {
    expect(coachFeedbackMessage(selected, vote, "  Давление с двух баз  ")).toEqual([
      "AI Coach rating=missed topics=opening,scouting",
      "coach=v2.5 model=openrouter:vendor/version-2:free lang=ru patch=5.0.15 matchup=TvZ positions=sc2",
      "Давление с двух баз",
    ].join("\n"));
    expect(selected.localReplayId).toBe(game.id);
  });

  it("shares only explicitly chosen details for the correct player", () => {
    expect(selected.roundedGap).toBe(-400);
    const withGap = { ...vote, includeGap: true };
    const summary = coachFeedbackMessage(selected, withGap, "");
    expect(summary).toContain("mmr_gap_100=-400");
    expect(summary).not.toMatch(/4751|4401|5321|6:53| at=|local-|Private|Opponent|hidden|3830|5030/);
    const late = coachReport(run, game, 2, "de", 950);
    const at = coachFeedbackMessage(late, { ...vote, includeMoment: true }, "");
    expect(at).toContain("at=15:00");
    expect(at).not.toContain("mmr_gap");
    for (const other of [
      coachReport(run, game, 1, "ru", 0), coachReport(run, game, 3, "ru", 0),
      coachReport({ ...run, review: null }, game, 2, "ru", 0),
      coachReport(run, { ...game, players: game.players.map(p => ({...p, replay_mmr: null})) }, 2, "en", 0),
    ]) expect(coachFeedbackMessage(other, withGap, "")).not.toContain("mmr_gap");
  });

  it("rounds equally in both directions, including exact ties and small differences", () => {
    for (const [gap, expected] of [[350, 400], [-350, -400], [-349, -300], [49, 0], [-49, 0], [0, 0]]) {
      const players = game.players.map(p => ({ ...p, replay_mmr: 4401 - gap }));
      const report = coachReport(run, { ...game, players }, 2, "en", 0);
      expect(report.roundedGap).toBe(expected);
      const text = coachFeedbackMessage(report, { ...vote, includeGap: true }, "");
      expect(text).toContain("mmr_gap_100=" + (expected > 0 ? "+" : "") + expected);
    }
    expect(estimateDifference(4000, { low: 3000, high: 4100 })).toBe(-450);
    for (const band of [{ low: 0, high: 900 }, { low: 9700, high: 10000 }, { low: 4, high: 1 }])
      expect(estimateDifference(4000, band)).toBeUndefined();
  });

  it("never passes arbitrary metadata or secrets into the message", () => {
    const bad = coachReport({ ...run, model: "openrouter:sk-1234567890123456", skill: "PrivateTag" },
      { ...game, patch: "PrivateTag" }, 2, "en", 0);
    expect(coachFeedbackMessage(bad, vote, "")).not.toMatch(/sk-|PrivateTag|patch=/);
  });
});
