import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { KeyStatus, Spending } from "../../../src/shared/ipc/analysis.js";
import { keyFor, ModelOptions, money } from "../../../src/renderer/analysis/providers.js";
import { SpendingSummary, usageTotals } from "../../../src/renderer/analysis/CoachSpending.js";

const direct = "anthropic:claude-sonnet-5-5";
const viaRouter = "openrouter:anthropic/claude-sonnet-5.5";
const status: KeyStatus = {
  state: "empty", offline: false, language: "en", skill: "v2.4", tagModel: direct, model: "gpt-6-luna",
  providers: { openai: "empty", openrouter: "saved", anthropic: "saved", kimi: "locked", qwen: "empty", gemini: "empty" },
  models: [
    { provider: "openai", id: "gpt-6-luna", label: "GPT-6 Luna", input: .1, cached: .01, output: .5 },
    { provider: "anthropic", id: direct, label: "Claude Sonnet 5.5", input: 2, cached: .1, output: 10 },
    { provider: "openrouter", id: viaRouter, label: "anthropic/claude-sonnet-5.5", input: null, cached: null, output: null },
    { provider: "openrouter", id: "openrouter:qwen/qwen3.8-flash", label: "qwen/qwen3.8-flash", input: null, cached: null, output: null },
    { provider: "kimi", id: "kimi:kimi-k3", label: "Kimi K3", input: 3, cached: .3, output: 15 },
  ],
};

describe("choosing a service for AI coach", () => {
  it("keeps the direct and routed Astra 6.3 choices tied to different connections", () => {
    const astra = "gpt-6.3-astra", route = "openrouter:openai/" + astra;
    const both: KeyStatus = {
      ...status, providers: { ...status.providers, openai: "saved" },
      models: [...status.models,
        { provider: "openai", id: astra, label: "GPT-6.3 Astra", input: 8, cached: .4, output: 40 },
        { provider: "openrouter", id: route, label: "openai/" + astra, input: null, cached: null, output: null }],
    };
    const html = renderToStaticMarkup(createElement(ModelOptions, { status: both, selected: direct, filter: "6.3 astra" }));
    expect(html).toContain('value="gpt-6.3-astra">GPT-6.3 Astra');
    expect(html).toContain('value="openrouter:openai/gpt-6.3-astra">OR · openai/gpt-6.3-astra');
    expect(keyFor(status, route)).toBe("saved");
    expect(keyFor(status, astra)).toBe("empty");
  });

  it("resolves each model against its own key, even if the default has no key", () => {
    expect(keyFor(status, status.model)).toBe("empty");
    expect(keyFor(status, direct)).toBe("saved");
    expect(keyFor(status, viaRouter)).toBe("saved");
    expect(keyFor(status, "kimi:kimi-k3")).toBe("locked");
    const html = renderToStaticMarkup(createElement(ModelOptions, { status, selected: direct }));
    expect(html).toContain('label="Claude"');
    expect(html).toContain('label="OpenRouter"');
    expect(html).toContain("OR · anthropic/claude-sonnet-5.5");
    expect(html).not.toContain("Kimi");
    expect(html).not.toContain("GPT");
  });

  it("preserves the current value while filtering and lets the user reopen a delisted model", () => {
    const html = renderToStaticMarkup(createElement(ModelOptions, { status, selected: direct, filter: "  Qwen " }));
    expect(html).toContain("qwen/qwen3.8-flash");
    expect(html).toContain("Claude Sonnet 5.5");
    expect(html).not.toContain(viaRouter);
    const spaced = renderToStaticMarkup(createElement(ModelOptions, {
      status, selected: direct, filter: "  claude  sonnet 5.5 ",
    }));
    expect(spaced).toContain(viaRouter);
    expect(spaced).not.toContain("qwen3.8");
    const old = renderToStaticMarkup(createElement(ModelOptions, { status, selected: "openrouter:publisher/retired" }));
    expect(old).toMatch(/<option(?=[^>]*disabled)[^>]*value="openrouter:publisher\/retired"/);
    const disconnected = renderToStaticMarkup(createElement(ModelOptions, { status, selected: status.model }));
    expect(disconnected).toMatch(/<option(?=[^>]*disabled)[^>]*value="gpt-6-luna"/);
  });
});

const review: Spending = {
  kind: "review", model: direct, input: 160, output: 40, requests: 1, metered: 1,
  billedCount: 0, billedUsd: 0, estimatedCount: 1, estimatedUsd: .03,
};
const routed: Spending = {
  ...review, model: viaRouter, input: 100, requests: 2, metered: 2, billedCount: 2, billedUsd: .12, estimatedCount: 0, estimatedUsd: 0,
};
const rows: Spending[] = [review, { ...review, kind: "tags", input: 10, output: 5 }, routed];

describe("local spending by model", () => {
  it("combines reviews with tags on the same connection only and tracks exact and estimated costs separately", () => {
    const { total, models } = usageTotals(rows, "all", "cost");
    expect(total).toMatchObject({ requests: 4, metered: 4, input: 270, output: 85, billedUsd: .12, estimatedUsd: .06 });
    expect(models.map(m => m.model)).toEqual([viaRouter, direct]);
    expect(usageTotals(rows, "all", "tokens").models.map(m => m.model)).toEqual([direct, viaRouter]);
    expect(usageTotals(rows, "tags", "requests").models).toMatchObject([{ model: direct, requests: 1, input: 10 }]);
    expect(usageTotals(rows, "review", "requests").total.requests).toBe(3);
    expect(usageTotals(rows, "all", "cost", "openrouter").total).toMatchObject({
      requests: 2, input: 100, output: 40, estimatedUsd: 0, billedUsd: .12,
    });
    expect(usageTotals(rows, "tags", "cost", "openrouter").models).toHaveLength(0);
  });

  it.each(["en", "ru", "de"] as const)("shows a combined estimate and a separate actual charge in %s", locale => {
    const html = renderToStaticMarkup(createElement(SpendingSummary, { models: status.models, rows, kind: "all", sort: "cost", locale }));
    expect(html).toContain("≈ $0.18");
    expect(html).toContain("≈ $0.06");
    expect(html).toContain(">$0.12<");
    expect(html).toContain("355");
    expect(html).toContain("OpenRouter");
    expect(html).toContain("Claude Sonnet");
    expect(html).not.toContain("NaN");
  });

  it("never presents missing or fractional usage as a free request", () => {
    const missing = { ...review, metered: 0, estimatedCount: 0, estimatedUsd: 0, input: 0, output: 0 };
    const html = renderToStaticMarkup(createElement(SpendingSummary, {
      models: [], rows: [missing], kind: "all", sort: "cost", locale: "en",
    }));
    expect(html).toContain("—");
    expect(html).not.toContain("$0");
    expect(money(undefined)).toBe("—");
    expect(money(0)).toBe("$0.00");
    expect(money(0.0000001)).toBe("<$0.000001");
  });
});
