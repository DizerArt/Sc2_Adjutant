import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MatchHistoryItem } from "../../../src/application/use-cases/list-match-history.js";
import catalog from "../../../resources/sc2-style-tags.json" with { type: "json" };
import germanUnits from "../../../resources/sc2-de.json" with { type: "json" };
import russianUnits from "../../../resources/sc2-ru-slang.json" with { type: "json" };
import { playstyleFromTags } from "../../../src/renderer/components/OpponentRaceProfile.js";
import { styleEvidence, styleId, styleLabel, taggedReplays } from "../../../src/renderer/components/style-tags.js";
import { UpdateButton, type UpdateState } from "../../../src/renderer/components/ComposeUpdates.js";
import { researchLabel } from "../../../src/renderer/analysis/roster-data.js";
import { unitLabel } from "../../../src/renderer/analysis/replay.js";
import { createTranslator } from "../../../src/renderer/i18n.js";

describe("tri-language style tags", () => {
  it("keeps all catalog IDs short, localised and unambiguous in every language", () => {
    for (const [id, info] of Object.entries(catalog)) {
      expect(id.length + 1).toBeLessThanOrEqual(16);
      expect(styleId("@" + id)).toEqual(id);
      for (const language of ["en", "ru", "de"] as const) {
        expect(styleLabel("@" + id, language)).toBe(info[language]);
        expect(styleId(info[language]), info[language]).toBe(id);
        if ("evidence" in info) expect(styleEvidence(id, language)).toBeTruthy();
      }
    }
  });
  it("distinguishes abbreviated build names from letters inside unrelated words", () => {
    expect(playstyleFromTags(["Offensive", "Angriffe"]).economy).toBe(0);
    expect(playstyleFromTags(["сбор"]).economy).toBe(0);
    expect(playstyleFromTags(["FE / 2 Rax"]).economy).toBeGreaterThan(0);
    expect(playstyleFromTags(["2 DT"]).unpredictable).toBeGreaterThan(0);
  });
  it("never relabels a custom tag, counts a concept once across languages and interprets German", () => {
    expect(styleLabel("My handwritten tag", "de")).toBe("My handwritten tag");
    expect(styleLabel("быстрая третья", "en")).toBe("быстрая третья");
    expect(styleLabel("@proxy2rax", "ru")).toBe("Прокси 2 барака");
    expect(styleId("2 Kasernen Proxy")).toBe("proxy2rax");
    const scored = playstyleFromTags(["@proxy2rax", "Frühe Dritte"]);
    expect(playstyleFromTags(["Proxy 2 Rax", "Прокси 2 барака", "Fast third", "frühe dritte"])).toEqual(scored);
    expect(scored).toEqual({ aggression: 1/3, economy: 1/3, unpredictable: 1/3 });
    expect(playstyleFromTags(["Angriff", "Frühpush"]).aggression).toBe(1);
    expect(playstyleFromTags(["Makro", "Wirtschaft", "Viele Arbeiter"]).economy).toBe(1);
    expect(playstyleFromTags(["Versteckt", "Tarnung", "Hinterhalt"]).unpredictable).toBe(1);
  });
  it("offers only linked matches with the selected opponent and race in reverse order", () => {
    const item = (playedAt: string, opponentId = "o", opponentRace = "Terran", replayPath = "sample.SC2Replay") =>
      ({ match: { opponentId, playedAt, opponentRace, replayPath } }) as MatchHistoryItem;
    const matches = [item("2026-01-19"), item("2026-01-20"), item("2026-01-21", "o", "Zerg"),
      item("2026-01-22", "another"), item("2026-01-23", "o", "Terran", "")];
    expect(taggedReplays(matches, "o", "Terran")).toEqual([matches[1].match, matches[0].match]);
    expect(taggedReplays(matches, "o", "Random")).toEqual([]);
  });
  it("has matching unit coverage and German research and navigation labels", () => {
    expect(Object.keys(germanUnits).sort()).toEqual(Object.keys(russianUnits).sort());
    expect(unitLabel("SCV", "de")).toBe("WBF");
    expect(unitLabel("SiegeTankSieged", "de")).toContain("Belagerungspanzer");
    expect(researchLabel("TerranInfantryWeaponsLevel3", "de")).toBe("Infanteriewaffen +3");
    expect(createTranslator("de")("nav.settings")).toBe("Einstellungen");
  });
});

describe("Compose update action", () => {
  const available = { status: "available", version: "2.0.1", bytes: 42 * 1048576, canInstall: true } as const;
  const check = vi.fn();
  const render = (locale: "ru" | "en" | "de", extra: Partial<UpdateState>) =>
    renderToStaticMarkup(createElement(UpdateButton, { locale, detail: true,
      state: { available, phase: "idle", percent: 0, supported: true, canInstall: true, check, ...extra } }));
  it("announces a new release without starting it", () => {
    expect(render("ru", {})).toContain("Доступно новое обновление");
    expect(render("en", {})).toContain("2.0.1 · 42 MB");
    expect(render("de", {})).toContain("Update verfügbar");
    expect(render("de", { phase: "downloading", percent: 44 })).toContain("44%");
    expect(render("en", { phase: "offline", available: undefined })).toContain("disabled");
    expect(render("ru", { phase: "updateInvalid" })).toContain("не прошли проверку");
    expect(render("en", { available: { ...available, canInstall: false } })).toContain("development build");
    expect(render("de", { phase: "current", available: undefined, canInstall: false })).toContain("Entwicklungsversion");
    expect(check).not.toHaveBeenCalled();
  });
});
