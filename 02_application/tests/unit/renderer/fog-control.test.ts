import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FogControl, type Perspective } from "../../../src/renderer/analysis/FogControl.js";

const duel = ["West", "East (you)"];
function render(value: Perspective, teams = duel, ru = false) {
  return renderToStaticMarkup(createElement(FogControl, {
    locale: ru ? "ru" : "en", value, teams, combined: teams.length !== 2 ? "All players" : ru ? "Обе команды" : "Both players",
    onChange: () => undefined,
  }));
}

describe("fog perspective control", () => {
  it("only shows the fog toggle when fog is off", () => {
    const off = render(null);
    expect(off).toContain('aria-pressed="false"');
    expect(off).not.toContain('type="radio"');
    expect(off).not.toContain("<select");
  });

  it.each([0, "all", 1] as const)("selects only %s while keeping fog enabled", side => {
    const html = render(side);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('role="radiogroup"');
    expect(html).not.toContain("<select");
    const radios = html.match(/<input [^>]+>/g) ?? [];
    expect(radios).toHaveLength(3);
    expect(radios.map(r => r.match(/value="([^"]+)"/)?.[1])).toEqual(["0", "all", "1"]);
    expect(new Set(radios.map(r => r.match(/name="([^"]+)"/)?.[1])).size).toBe(1);
    expect(radios[0]).toContain('aria-label="Left · West"');
    expect(radios[1]).toContain('aria-label="Both players"');
    expect(radios[2]).toContain('aria-label="Right · East (you)"');
    const active = radios.filter(r => r.includes("checked"));
    expect(active).toHaveLength(1);
    expect(active[0]).toContain('value="' + side + '"');
    expect(html).toContain('data-side="' + side + '"');
    expect(html).toContain('>' + (side === "all" ? "Both players" : duel[side]) + "</span>");
  });

  it("offers one position per scoreboard team even with multiple allies", () => {
    const html = render("all", ["А + Б", "В + Г"], true);
    expect(html).toContain('aria-label="Слева · А + Б"');
    expect(html).toContain('aria-label="Обе команды"');
    expect(html).toContain('aria-label="Справа · В + Г"');
  });

  it("retains a choice for each side in free-for-all replays", () => {
    const html = render(2, ["A", "B", "C"]);
    expect(html).not.toContain('type="radio"');
    expect(html.match(/<option /g)).toHaveLength(4);
    expect(html).toContain('value="2" selected="">C</option>');
  });
});
