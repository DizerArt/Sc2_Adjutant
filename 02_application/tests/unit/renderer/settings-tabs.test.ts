import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../../src/renderer/i18n.js";
import { AnalysisView } from "../../../src/renderer/components/AnalysisView.js";
import { AnalysisSettings } from "../../../src/renderer/analysis/AnalysisSettings.js";
import { CoachNotice } from "../../../src/renderer/analysis/CoachSettings.js";
import { forgetCache, formatSize, onCacheClear } from "../../../src/renderer/analysis/cache.js";
import { SettingsTabs } from "../../../src/renderer/components/SettingsTabs.js";

describe("Settings tabs", () => {
  it.each([
    ["en", "Settings", "Player Profile", "Diagnostics", "Voice Assistant", "AI Coach"],
    ["ru", "Настройки", "Профиль игрока", "Диагностика", "Голосовой помощник", "ИИ-коуч"],
  ] as const)("opens on the profile with four linked panels in %s", (language, title, ...labels) => {
    const html = renderToStaticMarkup(createElement(SettingsTabs, {
      t: createTranslator(language),
      playerProfile: createElement("form", { id: "profile-form" }),
      diagnostics: createElement("section", { id: "diagnostics" }),
      coach: createElement("section", { id: "coach-panel" }),
      voice: createElement("form", { id: "voice-form" }),
    }));

    expect(html).toContain(`aria-label="${title}"`);
    const buttons = html.match(/<button\b.*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(4);
    for (const [index, label] of labels.entries()) {
      const button = buttons[index];
      expect(button).toContain(label);
      expect(button).toContain('role="tab"');
      expect(button).toContain('type="button"');
      expect(button).toContain(`aria-selected="${index === 0}"`);
      expect(button).toContain(`tabindex="${index === 0 ? 0 : -1}"`);
      const panelId = button.match(/aria-controls="([^"]+)"/)?.[1];
      const tabId = button.match(/id="([^"]+)"/)?.[1];
      const panel = html.match(/<div\b[^>]*role="tabpanel"[^>]*>/g)?.[index];
      expect(panel).toContain(`id="${panelId}"`);
      expect(panel).toContain(`aria-labelledby="${tabId}"`);
      expect(panel?.includes("hidden")).toBe(index !== 0);
    }
    expect(html).toContain('id="profile-form"');
    expect(html).toContain('id="voice-form"');
    expect(html).toContain('id="diagnostics"');
  });

  it.each([
    ["en", "Open replay", "Replay viewer"],
    ["ru", "Открыть реплей", "Просмотр реплея"],
  ] as const)("presents local replay selection in %s", (language, action, title) => {
    const html = renderToStaticMarkup(createElement(AnalysisView, {
      t: createTranslator(language), language, active: true, request: {}, matches: [], onSettings: () => undefined,
    }));
    expect(html).toContain(action);
    expect(html).toContain(title);
    expect(html).not.toContain("<iframe");
  });

  it("can open the coach directly from a replay", () => {
    const html = renderToStaticMarkup(createElement(SettingsTabs, {
      t: createTranslator("en"), initialTab: "coach", playerProfile: null, voice: null, diagnostics: null, coach: "coach-content",
    }));
    expect(html).toMatch(/id="[^"]+-panel-coach" role="tabpanel" [^>]+>coach-content/);
    expect(html).toMatch(/id="[^"]+-tab-coach"[^>]+aria-selected="true"/);
  });
});

describe("Compose analysis settings", () => {
  it.each([
    ["ru", "Анализ", "Новые реплеи", "Удалить позиции", "Удалить разборы", "Qwen и OpenRouter"],
    ["en", "Analysis", "New replays", "Clear positions", "Clear reviews", "Qwen or OpenRouter"],
  ] as const)("keeps controls separate from the key and discloses the provider in %s", (language, label, title, clear, reviews, provider) => {
    const html = renderToStaticMarkup(createElement(SettingsTabs, {
      t: createTranslator(language), initialTab: "analysis", playerProfile: null, voice: null, diagnostics: null,
      analysis: createElement(AnalysisSettings, { language, enabled: true, onSaved: () => undefined }),
      coach: createElement("input", { id: "coach-key" }),
    }));
    expect(html.match(/role="tab"/g)).toHaveLength(5);
    expect(html).toMatch(/id="[^"]+-tab-analysis"[^>]+aria-selected="true"/);
    expect(html).toContain(label);
    expect(html).toContain(title);
    expect(html).toMatch(/<input[^>]+id="auto-refine-positions"[^>]+checked/);
    expect(html).toContain(clear);
    expect(html).toContain(reviews);
    expect(html).not.toContain('id="coach-key"');
    expect(renderToStaticMarkup(createElement(CoachNotice, { language }))).toContain(provider);
  });

  it("reports logical byte sizes consistently in both languages", () => {
    expect(formatSize(0, "ru")).toBe("0 Б");
    expect(formatSize(900, "en")).toBe("900 B");
    expect(formatSize(1450, "en")).toBe("1.5 KB");
    expect(formatSize(1_930_000, "ru")).toBe("1,93 МБ");
    expect(formatSize(2_540_000_000, "en")).toBe("2.54 GB");
  });

  it("invalidates only the chosen caches and unsubscribes closed views", () => {
    const events: string[] = [];
    const stop = onCacheClear(target => events.push(target));
    try {
      forgetCache("coach");
      forgetCache("positions");
      forgetCache("all");
    } finally { stop(); }
    forgetCache("all");
    expect(events).toEqual(["coach", "positions", "all"]);
  });
});
