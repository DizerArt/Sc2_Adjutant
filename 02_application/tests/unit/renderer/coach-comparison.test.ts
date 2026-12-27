import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoachPreviewData, CoachRun, ReplayData } from "../../../src/shared/ipc/analysis.js";
import { arrivalSeconds, beforeLossSeconds, checkpointSeconds, constructionSeconds, MatchEvidence } from "../../../src/renderer/analysis/CoachPreview.js";
import { CoachResponse } from "../../../src/renderer/analysis/CoachResponse.js";
import { estimateGap, OpeningMechanics, PlayerLevels } from "../../../src/renderer/analysis/CoachInsights.js";
import { CoachComparison, splitRuns, totalUsage } from "../../../src/renderer/analysis/CoachComparison.js";

const models = [
  { provider: "openai" as const, id: "gpt-6-luna", label: "GPT-6 Luna", input: .10, output: .50, cached: .01 },
  { provider: "openai" as const, id: "gpt-6.1-terra", label: "GPT-6.1 Terra", input: 1, output: 5, cached: .05 },
];
function run(id: string, model = models[0].id): CoachRun {
  return {
    id, model, createdAt: "2026-12-19T00:12:34Z", skill: "SC2 1.0", saved: true,
    usage: { input: 5600, output: 340, total: 5940, cached: 1040, written: 4200, reasoning: 135, estimatedUsd: .00345 },
    review: { summary: "Summary", advice: [], drill: "Practice" },
  };
}

describe("offline opening MMR", () => {
  const game = {
    blizzard_map: true, unscaled: false, game_seconds: 327,
    players: [1, 2].map(n => ({
      name: "Player " + n, color: null, pid: n, team: n - 1, human: true, replay_mmr: 5890 + n,
      opening_mechanics: { estimate: 4000 + n * 100, active_windows: 22, spaced_commands: 135, groups: 4, camera_commands: 12 },
    })),
  };
  it("works without an API connection and keeps replay ratings hidden in every language", () => {
    for (const locale of ["en", "ru", "de"] as const) {
      const html = renderToStaticMarkup(createElement(OpeningMechanics, { game, locale }));
      expect(html).toContain("0:00–4:00");
      expect(html).toContain("4100");
      expect(html).toContain("4200");
      expect(html).toContain("22/24");
      expect(html).not.toMatch(/5891|5892/);
      expect(html).toContain('aria-pressed="false"');
    }
    const short = { ...game, game_seconds: 231, players: game.players.map(p => ({ ...p, opening_mechanics: undefined })) };
    expect(renderToStaticMarkup(createElement(OpeningMechanics, { game: short, locale: "ru" }))).toContain("четыре полные минуты");
    const team = { ...game, players: [...game.players, ...game.players] };
    expect(renderToStaticMarkup(createElement(OpeningMechanics, { game: team, locale: "en" }))).toBe("");
  });

  it("identifies local ratings and preserves the saved point even without league thresholds", () => {
    const html = renderToStaticMarkup(createElement(PlayerLevels, {
      locale: "ru", players: game.players, timings: s => s,
      levels: { region: "CN", season: 69, format: "1v1", method: "mechanics-4m", players: [
        { pid: 1, role: "you", estimate: 3800, evidence: "First decision", uncertainty: "One game",
          band: { low: 3300, high: 4300, league: null, confidence: "low" } },
      ] },
    }));
    expect(html).toContain("≈ 3800 MMR");
    expect(html).toContain("по механике с 0:00 до 4:00");
    expect(html).toContain("нет надёжных границ лиг");
    expect(html).not.toMatch(/4100|5891|Сезон/);
  });
});

describe("AI coach comparison", () => {
  it("uses the last sample of each model and keeps earlier runs selectable", () => {
    const runs = [run("3"), run("2", models[1].id), run("1")];
    expect(splitRuns(runs)).toEqual({ latest: runs.slice(0, 2), earlier: [runs[2]] });
    const markup = renderToStaticMarkup(createElement(CoachComparison, {
      runs, models, selected: runs[0], locale: "ru", disabled: false, onSelect: () => undefined,
    }));
    expect(markup.match(/class="coach-run"/g)).toHaveLength(3);
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(markup).toContain("GPT-6.1 Terra");
    expect(markup).toContain("Вход <b>5600</b>");
    expect(markup).toContain("Выход <b>340</b>");
    expect(markup).toContain("Всего <b>5940</b>");
    expect(markup).toContain("≈ $0.00345");
    expect(markup).toContain("Рассуждение <b>135</b>");
    expect(markup).toContain("Из кэша <b>1040</b>");
    expect(markup).toContain("В кэш <b>4200</b>");
  });

  it("sums each billed run once and never silently totals incomplete usage", () => {
    const priced = run("1");
    const noRate = { ...run("2"), usage: { ...priced.usage!, estimatedUsd: null } };
    expect(totalUsage([priced,run("3")])).toEqual({ tokens: 11_880, costUsd: .0069, estimated: true });
    expect(totalUsage([priced,noRate])).toEqual({ tokens: 11_880, costUsd: null, estimated: false });
    expect(totalUsage([priced,{ ...run("3"), usage:null }])).toBeNull();
  });

  it("uses the charge from OpenRouter ahead of a rate, including zero", () => {
    const direct = run("1");
    const router = { ...run("2", "openrouter:openai/gpt-6-luna"), usage: { ...direct.usage!, billedUsd: 0 } };
    expect(totalUsage([router])).toEqual({ tokens: 5940, costUsd: 0, estimated: false });
    expect(totalUsage([direct, router])).toEqual({ tokens: 11880, costUsd: .00345, estimated: true });
    const markup = renderToStaticMarkup(createElement(CoachComparison, {
      runs: [router], models, selected: router, locale: "de", disabled: false, onSelect: () => undefined,
    }));
    expect(markup).toContain("OpenRouter · openai/gpt-6-luna");
    expect(markup).toContain(">$0.00<");
    expect(markup).not.toContain("≈ $");
  });

  it("retains a reported charge with unknown token counts", () => {
    const priced = run("1", "openrouter:publisher/model");
    priced.usage = {input: null, output: null, total: null, cached: null, written: null, reasoning: null, estimatedUsd: null, billedUsd: 0.0007};
    const markup = renderToStaticMarkup(createElement(CoachComparison, {
      runs: [priced], models, selected: priced, locale: "en", disabled: false, onSelect: () => undefined,
    }));
    expect(markup).toContain(">$0.0007<");
    expect(markup).toContain("Usage was not available");
    expect(totalUsage([priced,run("2")])).toBeNull();
  });

  it("distinguishes an unavailable cost or missing usage from a free call", () => {
    const selected = { ...run("1"), usage: null, saved: false };
    const markup = renderToStaticMarkup(createElement(CoachComparison, {
      runs: [selected], models, selected, locale: "en", disabled: false, onSelect: () => undefined,
    }));
    expect(markup).toContain("Usage was not available");
    expect(markup).toContain("Could not save");
    expect(markup).not.toContain("$0");
  });
});

describe("Coach response on the replay timeline", () => {
  function render(selected: CoachRun, ru: boolean, oldBattleNumbers = false, players: ReplayData["players"] = [], result: "win" | "loss" | null = "loss") {
    return renderToStaticMarkup(createElement(CoachResponse, {
      run: selected, skill: "v2.4", players, result, oldBattleNumbers, answer: ru ? "ru" : "en", hz: 20, seconds: 630,
      battles: [{ id: 1, start: 2000, end: 2500, x: 10, y: 20, losses: [0] }],
      onTime: () => undefined, onBattle: () => undefined,
    }));
  }

  it("renders v2 comparisons, timed decisions, six areas and a real fight", () => {
    const current = run("new");
    current.skill = "v2.0";
    current.positionSummary = true;
    current.review = {
      summary: "Окно 4:00–5:11.", opponent_edge: "Их доход выше", your_edge: "У вас больше армии",
      decision: "Проверь третью в 4:15.", drill: "Повтори.",
      fundamentals: { bases: "База", production: "Армия", workers: "Рабочие", supply: "Лимит", scouting: "Разведка", composition: "Ответ" },
      advice: [{ battle: 1, tip: "Бой" }],
    };
    const html = render(current, true);
    expect(html.match(/<details>/g)).toHaveLength(6);
    expect(html.match(/class="coach-time"/g)).toHaveLength(3);
    expect(html).toContain("Перейти к моменту 4:15");
    expect(html).toContain("1:40 · Бой #1");
    expect(html).toContain("Что лучше сделал соперник");
    expect(html).toContain("Что лучше получилось у вас");
    expect(html).toContain("Как ответить на билд");
    expect(html).toContain("сводка позиций SC2");
  });

  it("shows both openings, their impact and a playable earlier decision before the later verdict", () => {
    const current = run("opening");
    current.skill = "v2.2";
    current.review = {
      summary: "Два барака против нексуса в 1:24.",
      opening: { impact: "В 3:22 размен не окупился.", adjustment: "Отход при виде батарейки в 3:05." },
      outlook: { state: "critical", at: "6:26", verdict: "Положение аховое.", hold: "Закрой вход.", risk: "Дроп." },
      advice: [], drill: "Проверь тайминг.",
    };
    const html = render(current, true);
    expect(html).toContain("Сохранённый разбор");
    expect(html).toContain("Для оптимизации билда и оценки уровня нужен новый запрос");
    expect(html.match(/Два барака/g)).toHaveLength(1);
    expect(html.match(/Положение аховое/g)).toHaveLength(1);
    const order = ["Краткий разбор", "Два барака", "Что дал дебют", "Перейти к моменту 3:22",
      "Решение в дебюте", "Перейти к моменту 3:05", "Критическое положение", "Положение аховое", "Как удержать позицию"];
    let previous = -1;
    for (const part of order) {
      expect(html.indexOf(part)).toBeGreaterThan(previous);
      previous = html.indexOf(part);
    }
    const en = render(current, false);
    expect(en).toContain("Summary");
    expect(en).toContain("Opening outcome");
    expect(en).toContain("Early decision");
  });

  it("renders two independent practice tables with ordered target times and no fictional replay links", () => {
    const current = run("tables");
    current.skill = "v2.4";
    const pressure = {
      title: "Two-rax pressure", when: "After scouting a greedy expansion.",
      buildings: [{ seconds: 48, instruction: "Start the first barracks" }],
      units: [{ seconds: 0, instruction: "Queue an SCV" }],
      upgrades: [{ seconds: 188, instruction: "Research Stim" }],
      actions: [{ seconds: 60, instruction: "Scout the natural" }, { seconds: 270, instruction: "Move out with two medivacs" }],
    };
    current.review = {
      summary: "Plan", advice: [], drill: "Practice",
      optimization: {
        plan: "Pressure", steps: [{ at: "0:49", change: "Stay on gas", why: "Earlier tech" }],
        checkpoint: "Watch the reaper.",
        variants: [pressure, { ...pressure, title: "Hold the ramp", upgrades: [], actions: [
          { seconds: 720, instruction: "Defend <third>" },
        ] }],
      },
    };
    const en = render(current, false);
    expect(en.match(/<details class="practice-build">/g)).toHaveLength(2);
    expect(en.match(/<table aria-label=/g)).toHaveLength(2);
    expect(en.match(/class="coach-time"/g)).toHaveLength(1);
    expect(en).toContain("4:30</time>");
    expect(en).toContain("12:00</time>");
    expect(en).toContain("Defend &lt;third&gt;");
    const indexes = ["Queue an SCV", "Start the first barracks", "Scout the natural", "Research Stim",
      "Move out with two medivacs", "Hold the ramp"].map(text => en.indexOf(text));
    expect(indexes[0]).toBeGreaterThan(0);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    current.review.optimization!.variants = [pressure];
    const ru = render(current, true);
    expect(ru.match(/<details class="practice-build">/g)).toHaveLength(1);
    expect(ru).not.toContain("Сохранённый разбор");
    expect(ru).toContain("Билды для тренировки");
    expect(ru).toContain("Действие");
    expect(ru).toContain("Грейд");
  });

  it("adds the local Cyclone prerequisite for patch-matched Terran recommendations only", () => {
    const current = run("cached");
    current.review = { summary: "Enemy Cyclone", drill: "Scout", advice: [], optimization: {
      steps: [], plan: "Pressure", checkpoint: "Scout", variants: [{ title: "Attack", when: "After scouting",
        units: [], buildings: [], upgrades: [], actions: [] }],
    }};
    const renderPatch = (terranPatch?: string, answer: "ru" | "en" | "de" = "ru") =>
      renderToStaticMarkup(createElement(CoachResponse, {
        run: current, terranPatch, result: "win", answer, hz: 22.4, seconds: 630,
        battles: [], onTime: () => undefined, onBattle: () => undefined,
      }));
    expect(renderPatch("5.0.17")).not.toContain("coach-requirement");
    current.review.optimization!.variants![0].units.push({ seconds: 148, instruction: "Закажи циклона" });
    expect(renderPatch("5.0.17")).toContain("готовая техлаба");
    expect(renderPatch("5.0.13")).not.toContain("coach-requirement");
    expect(renderPatch()).not.toContain("coach-requirement");
    current.review.advice.push({ battle: 0, tip: "Train a Cyclone" });
    expect(renderPatch("5.0.17", "en").match(/completed Tech Lab/g)).toHaveLength(1);
    current.review.optimization = undefined;
    current.review.advice = [{ battle: 0, tip: "Baue zwei Zyklone" }];
    expect(renderPatch("5.0.17", "de")).toContain("fertiges Tech-Labor");
  });

  it("compares the blind estimate with the local rating, including old and clipped ranges", () => {
    expect(estimateGap(4483, { low: 2600, high: 3200 })).toBe("−1583");
    expect(estimateGap(4250, { low: 4100, high: 5100 })).toBe("+350");
    expect(estimateGap(3500, { low: 3000, high: 4000 })).toBe("0");
    expect(estimateGap(600, { low: 0, high: 700 })).toBeUndefined();
    expect(estimateGap(600, { low: 0, high: 700 }, 200)).toBe("−400");
  });

  it("links actual build decisions only and shows anonymous assessments next to the correct players", () => {
    const current = run("levels");
    current.skill = "v2.3";
    current.review = { summary: "Plan", advice: [], drill: "Practice" };
    current.review.optimization = {
      plan: "Proxy pressure from two barracks",
      steps: [{ at: "0:49", change: "Cover the first bunker by 2:30.", why: "Keep both SCVs alive." }],
      checkpoint: "Leave if the battery is up by 3:05.",
    };
    current.review.player_levels = { region: "EU", format: "1v1", season: 69, players: [
      { pid: 3, role: "opponent_1", evidence: "Extra base at 5:00.", uncertainty: "Short game." },
      { pid: 4, role: "you", evidence: "Early pressure.", uncertainty: "One game.",
        band: { low: 4100, high: 5100, league: "master", confidence: "low" } },
    ] };
    const players: ReplayData["players"] = [
      { pid: 3, team: 0, name: "Opponent <P>", color: null, apm: 0 },
      { pid: 4, team: 1, name: "Selected", color: null, apm: 159, replay_mmr: 4711 },
    ];
    const html = render(current, true, false, players);
    expect(html).toContain("Оптимизация билд-ордера");
    expect(html).toContain("Предполагаемый план");
    expect(html).toContain("Что проверить в следующей игре");
    expect(html).toContain("Перейти к моменту 0:49");
    expect(html).toContain("Перейти к моменту 5:00");
    expect(html).not.toContain("Перейти к моменту 2:30");
    expect(html).not.toContain("Перейти к моменту 3:05");
    expect(html).toContain("EU · 1v1 · Сезон 69");
    expect(html.indexOf("Selected")).toBeLessThan(html.indexOf("Opponent &lt;P&gt;"));
    expect(html).toContain("Мастер+");
    expect(html).toContain("4100–5100 MMR");
    expect(html).toContain("159 APM");
    expect(html).toContain("Мало данных для оценки MMR");
    expect(html).toContain("Сверить с MMR из файла");
    expect(html).not.toContain("4711");
    expect(html).toContain("Сохранённый разбор · Coach v2.3");
    expect(html).toContain("Таблицы билдов появятся в новом разборе");
    const en = render(current, false);
    expect(en).toContain("Build order optimization");
    expect(en).toContain("Master+");
    expect(en).toContain("Low confidence");
    expect(en).not.toContain("Compare with replay MMR");
    current.review.player_levels = { unavailable: "short" };
    const short = render(current, true, false, players);
    expect(short).toContain("Матч короче трёх минут");
    expect(short).not.toContain("Мастер+");
    expect(short).not.toContain("Сверить с MMR");
    expect(short).toContain("Оптимизация билд-ордера");
    current.review.player_levels = { unavailable: "race" };
    expect(render(current, true)).toContain("стандартные расы SC2");
  });

  it("retains the single verdict and both options of an archived v2.1 review", () => {
    const current = run("critical");
    current.skill = "v2.1";
    current.review = {
      summary: "За счёт равных разменов не отыграться.", your_edge: null,
      opponent_edge: "Соперник раньше вышел на третью.",
      outlook: { state: "critical", at: "6:04", hold: "Закрой вход.", risk: "Дроп в 6:26, если путь свободен." },
      advice: [], drill: "Повтори защиту.",
    };
    const html = render(current, true);
    expect(html).toContain('data-state="critical"');
    expect(html).toContain("Перейти к моменту 6:04");
    expect(html).toContain("Перейти к моменту 6:26");
    expect(html).toContain("Критическое положение");
    expect(html).toContain("Как удержать позицию");
    expect(html).toContain("Риск ради камбэка");
    expect(html).not.toContain("coach-edge player");
    expect(html).toContain("Сохранённый разбор");
    expect(html).toContain("нужен новый запрос к API");
    expect(html).not.toContain("coach-summary");
    expect(html.match(/За счёт равных/g)).toHaveLength(1);
    expect(html.indexOf("Критическое положение")).toBeLessThan(html.indexOf("Как удержать позицию"));
    expect(render(current, false)).toContain("A comeback gamble");
    current.review.outlook!.state = "ahead";
    const ahead = render(current, false);
    expect(ahead).toContain("Playing from ahead");
    expect(ahead).toContain("When to take a risk");
    expect(ahead).not.toContain("comeback");
  });

  it("prioritizes the habit, timed decisions and evidenced macro issues before reference material", () => {
    const current = run("lesson");
    current.skill = "v3.0";
    current.review = {
      summary: "Ты выбрал экспанд после барака.",
      drill: "Проверь путь лингов перед выходом рипера.",
      macro: {
        production: { grade: "strong", note: "Прикрытие вернулось." },
        workers: { grade: "sound", note: "Производство восстановилось." },
        spending: { grade: "improve", note: "В 4:30 остались ресурсы." },
        supply: { grade: "unknown", note: "Мало наблюдений." },
        bases: { grade: "improve", note: "ЦЦ достроен позже." },
      },
      advice: [
        { at: "1:40", battle: 1, signal: "fix", play: "Линги зашли на натурал.", why: "Потерян строитель.", tip: "Перекрой путь." },
        { at: "3:32", battle: 0, signal: "keep", play: "Роучи отошли.", why: "Прикрыта минералка.", tip: "Сохрани позицию." },
      ],
      player_levels: { unavailable: "short" },
      outlook: { state: "behind", at: "1:40", verdict: "Положение осложнилось.", hold: "Удерживай натурал.", risk: null },
    };
    const html = render(current, true);
    expect(html.match(/Ты выбрал экспанд/g)).toHaveLength(1);
    expect(html.match(/Проверь путь/g)).toHaveLength(1);
    expect(html.indexOf("Проверь путь")).toBeLessThan(html.indexOf("Линги зашли"));
    expect(html).toContain("Перейти к моменту 1:40");
    expect(html).toContain("Перейти к моменту 3:32");
    expect(html).toContain("Перейти к моменту 4:30");
    expect(html).toContain('class="lesson-fight"');
    expect(html).toContain("Что исправить");
    expect(html).toContain("Удачное решение");
    expect(html.indexOf("ЦЦ достроен")).toBeLessThan(html.indexOf("Прикрытие вернулось"));
    expect(html.match(/<details data-grade="improve" open=""/g)).toHaveLength(2);
    expect(html).toContain('<details class="lesson-reference">');
    expect(html).toContain("Удерживай натурал.");
    expect(html).not.toContain('class="coach-risk"');
    const withoutBattle = render(current, true, true);
    expect(withoutBattle).not.toContain('class="lesson-fight"');
    expect(withoutBattle).toContain("Перейти к моменту 1:40");
    for (const result of ["win", null] as const) {
      for (const version of ["v3.0", "v2.5"]) {
        const saved = { ...current, skill: version, review: { ...current.review, macro: version === "v3.0" ? current.review.macro : undefined } };
        const safe = render(saved, true, false, [], result);
        expect(safe).not.toContain("Удерживай натурал.");
        expect(safe).not.toContain("Положение осложнилось.");
        expect(safe.match(/Ты выбрал экспанд/g)).toHaveLength(1);
      }
    }
  });

  it("keeps time links when hallucination filtering may have renumbered old fights", () => {
    const old = run("previous");
    old.skill = "v2.0";
    old.review!.advice.push({ battle: 1, tip: "Retreat at 1:39." });
    expect(render(old, false)).toContain("tip-time");
    const html = render(old, false, true);
    expect(html).not.toContain("tip-time");
    expect(html).toContain("predates hallucination tracking");
    expect(html).toContain("Jump to 1:39");
  });

  it("keeps older local reviews usable and ignores invalid time strings and markup", () => {
    const legacy = run("old");
    legacy.skill = "v1.1";
    legacy.review = {
      summary: "1:79, 10:31, 12:05:12, P1:07 <i>4:33</i>", drill: "0:00 and 10:30",
      advice: [{ battle: 70, tip: "Plan" }],
    };
    const html = render(legacy, false);
    expect(html).toContain("Saved review");
    expect(html).not.toContain("Includes SC2");
    expect(html).not.toContain("<details>");
    expect(html).not.toContain("<i>");
    expect(html).toContain("&lt;i&gt;");
    expect(html).not.toContain("tip-time");
    expect(html.match(/class="coach-time"/g)).toHaveLength(3);
    expect(html).toContain("Jump to 4:33");
    expect(html).toContain("Jump to 10:30");
  });
});

describe("Local coaching evidence", () => {
  const match: ReplayData = {
    game_seconds: 600.25, elapsed_gameloops: 12005, id: "local", map: "Example",
    players: [0, 1].map(team => ({ pid: team + 1, team, color: null, name: "private" + team })),
    teams: [{ label: "A" }, { label: "B" }], map_background: { status: "unavailable" },
    events: [{ tick: 8107, team: 0, owner_pid: 1, killer_pid: 2, tag: 4, x: 5, y: 6, unit: "SCV" }],
    battles: [{ id: 1, start: 8100, end: 8250, x: 5, y: 6, losses: [0] }],
    resource_timeline: [],
    economy: [{ tick: 7143, pid: 1, workers: 44, minerals: 81, gas: 0, mineral_rate: 570, gas_rate: 0, used: 0, cap: 0 }],
    story: { bounds: null, events: [], deposits: [], targets: [], movement: { status: "available", fresh_ticks: 224, samples: [] } },
  };
  const observations: CoachPreviewData = {
    comparison: { at: ["5:57"], you: { workers_active: [44] }, opponents: [{ workers_active: [60] }] },
    selected_engagements: [{ battle: 1 }],
  };

  it("seeks to fractional economy times and to the game loop before a loss", () => {
    expect(checkpointSeconds(match, "5:57")).toBe(357.15);
    expect(checkpointSeconds(match, "10:00")).toBe(600.25);
    expect(checkpointSeconds(match, "1:00")).toBeUndefined();
    expect(beforeLossSeconds(match, 1)).toBe(405.3);
    expect(beforeLossSeconds(match, 2)).toBeUndefined();
  });

  it("leaves out inferred scouting when only replay events are available", () => {
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game: match, pid: 1, locale: "en", onTime: () => undefined, data: observations,
    }));
    expect(html).toContain("Jump to 5:57");
    expect(html).toContain("<b>44</b> / <b>60</b>");
    expect(html).toContain("All match data for AI");
    expect(html).not.toContain("private");
    expect(html).not.toContain("evidence-scout");
  });

  it("resolves rounded construction labels to the matching player, structure and game loop", () => {
    const event = { tick: 980, sequence: 1, unit: "Barracks", kind: "spawn" as const, category: "building" as const,
      ready: false, owner_pid: 1, tag: 1, team: 0, position_tick: 980, x: 45, y: 29 };
    const game = { ...match, story: { ...match.story, events: [
      { ...event, owner_pid: 2 }, { ...event, unit: "Bunker" }, { ...event, tick: 987 },
      { ...event, kind: "ready" as const, ready: true, tick: 1926 },
    ] }};
    const site = { pid: 1, type: "Barracks", kind: "spawn" as const };
    expect(constructionSeconds(game, "0:49", site)).toBeCloseTo(49.35);
    expect(constructionSeconds(game, "1:36", { ...site, kind: "ready" })).toBeCloseTo(96.3);
    expect(constructionSeconds(game, "0:49", { ...site, kind: "death" })).toBeUndefined();
    expect(constructionSeconds(game, "0:50")).toBeUndefined();
  });

  it("seeks to a real ready unit in the selected player's early production in team matches", () => {
    const event = { tick: 2900, sequence: 1, unit: "Phoenix", kind: "spawn" as const, category: "army" as const,
      ready: true, owner_pid: 1, tag: 1, team: 0, position_tick: 2900, x: 45, y: 29 };
    const game = { ...match, players: [...match.players, { pid: 3, team: 1, name: "private3", color: null }],
      story: { ...match.story, events: [
        { ...event, owner_pid: 2 }, { ...event, hallucination: true }, { ...event, ready: false },
        { ...event, kind: "death" as const }, { ...event, unit: "Zealot" }, { ...event, tick: 2907 },
      ] } };
    expect(arrivalSeconds(game, 1, "2:25", "Phoenix")).toBeCloseTo(145.35);
    expect(arrivalSeconds(game, 1, "2:25", "VoidRay")).toBeUndefined();
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game, pid: 1, locale: "en", onTime: () => undefined, data: { ...observations,
        your_timing: { completed_construction: [], early_field_arrivals: [["2:25", "Phoenix"]] } },
    })).split("evidence-raw")[0];
    expect(html).toContain("Your first units");
    expect(html).toContain("Jump to 2:25");
    expect(html).toContain("Phoenix");
    expect(html).not.toContain("private");
  });

  it("shows the early trade and interleaves both build orders including unfinished sites", () => {
    const data: CoachPreviewData = {
      comparison: { ...observations.comparison, opening_exchange: {
        battle: 4, before: { at: "3:20", workers: [18,32], force_value: [550,325] }, after: null,
      }},
      selected_engagements: [{ battle: 4, from: "3:22", to: "3:32", first_loss_zone: "enemy_expansion",
        losses: { you: { Marauder: 2, Marine: 3 }, opponents: { Stalker: 1 } } }],
      your_timing: {
        completed_construction: [{ type: "Barracks", start: "0:49", ready: "1:36", zone: "forward", before: ["0:43", 14, 23, 13, 175, 0] },
          { type: "Starport", start: "5:02", ready: "5:38" }],
        ended_unfinished: [{ type: "Bunker", start: "2:27", ended: "2:36", zone: "enemy_expansion" }],
      },
      opponent_timing: { completed_construction: [{ type: "Nexus", start: "1:24", ready: "2:36", zone: "own_expansion" }],
        early_field_arrivals: [["2:22", "Stalker"]] },
    };
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game: match, pid: 1, locale: "en", onTime: () => undefined, data,
    })).split("evidence-raw")[0];
    expect(html).toContain("Opening · first 5 minutes");
    expect(html).toContain("Jump to 3:22");
    expect(html).toContain("Jump to 0:43");
    expect(html).toContain("Opponent’s first units");
    expect(html).toContain("Jump to 2:22");
    expect(html).toContain("supply 14/23 · workers 13");
    expect(html).toContain("Minerals 175 · gas 0");
    expect(html).toContain("2 × Marauder");
    expect(html).toContain("<b>550</b> / <b>325</b>");
    expect(html).toContain("forward");
    expect(html).toContain("enemy expansion");
    expect(html).toContain("Unfinished");
    expect(html).toContain("Nexus");
    expect(html.indexOf("Barracks")).toBeLessThan(html.indexOf("Nexus"));
    expect(html.indexOf("Nexus")).toBeLessThan(html.indexOf("Bunker"));
    expect(html).not.toContain("Starport");
    expect(html).not.toContain("private");
  });

  it("shows the free per-player evidence including nonzero, zero and unknown metrics", () => {
    const profile = { race: "Zerg", apm: 0, workers_killed: 4, workers_lost: 0, peak_workers: 59,
      peak_income_mg_per_min: 3450, estimate_allowed: false, at_cap_samples: [2, 20] as [number, number] };
    const data: CoachPreviewData = { ...observations, performance: { format: "1v1", season: 69,
      trade_windows: [{ battle: 4, from: "3:20", to: "3:34", your_loss: 500, opponent_loss: 175 }],
      players: {
      opponent_1: profile, you: { ...profile, race: "Terran", apm: null, estimate_allowed: true,
        execution: { phases: [{ from: "4:00", through: "5:57", workers_active: 41, workers_lost: 3, at_cap: [2,17], median_mineral_bank_s: 13 }],
          s68_comparison: { live_workers_6m: [42,31,40,45], income_at: "7:58", income_mg_near_8m: [2583,2225,2714,3112] } },
        resource_trade: { destroyed: 375, lost: 1575, through: "7:13" },
        map_presence: { forward_samples: 40, three_plus_forward_samples: 18, observed_samples: 90, first_forward: "2:25" } },
    } } };
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game: match, pid: 1, locale: "ru", onTime: () => undefined, data,
    })).split("evidence-raw")[0];
    expect(html).toContain("Данные для оценки уровня");
    expect(html).toContain("Исполнение по этапам");
    expect(html).toContain("Перейти к моменту 5:57");
    expect(html).toContain("13 с");
    expect(html).toContain("2/17");
    expect(html).toContain("2583");
    expect(html).toContain("Replay Dojo");
    expect(html).toContain("Перейти к моменту 7:58");
    expect(html).toContain("Вы · Терран");
    expect(html.indexOf("Вы · Терран")).toBeLessThan(html.indexOf("Соперник · Зерг"));
    for (const [locale, first, second] of [["de", "Du · Terraner", "Gegner · Zerg"], ["en", "You · Terran", "Opponent · Zerg"]] as const) {
      const localized = renderToStaticMarkup(createElement(MatchEvidence, {
        game: match, pid: 1, locale, onTime: () => undefined, data,
      })).split("evidence-raw")[0];
      expect(localized).toContain(first);
      expect(localized.indexOf(first)).toBeLessThan(localized.indexOf(second));
    }
    expect(html).toContain("APM</dt><dd>—");
    expect(html).toContain("APM</dt><dd>0");
    expect(html).toContain("375 / 1575");
    expect(html).toContain("500 / 175");
    expect(html).toContain("Перейти к моменту 3:34");
    expect(html).toContain("Замеры на лимите</dt><dd>2 / 20");
    expect(html).toContain("44%");
    expect(html).toContain("20%");
    expect(html).toContain("Перейти к моменту 2:25");
    expect(html).toContain("Мало данных для оценки MMR");
    expect(html).not.toContain("private");
  });

  it("shows clickable macro evidence separately from selected-player coaching", () => {
    const sight = { enemy_halls: [], small_group_windows: 0, tech_possible_first_sight: {} };
    const data: CoachPreviewData = {
      comparison: {
        at: [], you: { workers_active: [], spending: { peak_used: 200, first_used_200: "7:35", approx_at_200_s: 21,
          first_drop_after_max: { at: "8:09", used: 163, back_to_190: null },
          check_bank_with_room: { from: "5:02", through: "5:33", min_minerals: 583 } } },
        opponents: [{ workers_active: [], spending: { peak_used: 190.5, approx_at_200_s: 0 } }],
      },
      position_summary: { through: "10:00", scouting: { your_team: sight, opposing_team: sight }, fights: [],
        production_windows: { you: { workers: { checked_through: "6:00", seconds_with_any_active: 304,
          longest_internal_gap: ["3:05", "3:27"] }, cc_progress_stall: { from:"2:37", through:"2:50" } } } },
      selected_engagements: [],
    };
    for (const [locale, heading] of [["ru","Производство и запасы"],["de","Produktion und Rücklagen"],["en","Production and reserves"]] as const) {
      const html = renderToStaticMarkup(createElement(MatchEvidence, {
        game: match, pid: 1, locale, onTime: () => undefined, data,
      })).split("evidence-raw")[0];
      expect(html).toContain(heading);
      expect(html).toContain("≥ 583");
      expect(html).toContain("≈ 21");
      expect(html).toContain("190.5");
      expect(html).toContain("3:27");
      expect(html).toContain("2:37");
      expect(html).not.toContain("Back to 190");
    }
  });

  it("shows paired force and supply gaps and keeps illusory scouts distinct", () => {
    const sight = { enemy_halls: [{ at_site_from: "4:00", possible_first_sight: "6:04",
      source: "Phoenix", source_hallucination: true }], small_group_windows: 1, tech_possible_first_sight: {} };
    const data: CoachPreviewData = {
      comparison: {
        at: ["6:04", "6:26"],
        sustained_deficit: { from: "6:04", through: "6:26", widest_supply_gap_at: "6:26", samples: 4 },
        you: { workers_active: [29, 33], supply_used_cap: [[55, 62], [61, 70]],
          active_forces_mg: [[1000, 125], [1200, 275]], income_mg_per_min: [[1500, null], [1780, 346]] },
        opponents: [{ workers_active: [55, 59], supply_used_cap: [[76, 80], [90, 100]],
          active_forces_mg: [[1300, 250], [1500, 350]], income_mg_per_min: [[2175, 385], [2500, 416]] }],
      },
      selected_engagements: [],
      position_summary: { through: "10:00", scouting: { your_team: sight, opposing_team: sight }, fights: [] },
    };
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game: match, pid: 1, locale: "ru", onTime: () => undefined, data,
    }));
    expect(html).toContain("Серьёзное отставание");
    expect(html).toContain('Лимит <b data-sign="-1">−29</b>');
    expect(html).toContain('Доход/мин <b data-sign="-1">−790</b>');
    expect(html).toContain('Стоимость войск <b data-sign="-1">−375</b>');
    expect(html).not.toContain('Базы <b data-sign');
    expect(html.match(/data-deficit="true"/g)).toHaveLength(4);
    expect(html).toContain("<b>61</b> / <b>90</b>");
    expect(html).toContain("<b>1475</b> / <b>1850</b>");
    expect(html).toContain("<b>2126</b> / <b>2916</b>");
    expect(html).toContain("<b>—</b> / <b>2560</b>");
    expect(html).toContain("(иллюзия)");
    expect(html).toContain("Перейти к моменту 6:26");
  });

  it("includes potential scouting and measured movement for two teams without comparing a player to a team", () => {
    const sight = { enemy_halls: [{ at_site_from: "4:00", possible_first_sight: "7:16", source: "LiberatorAG" }],
      small_group_windows: 2, tech_possible_first_sight: { RoachWarren: "4:19" } };
    const game = { ...match, players: [...match.players, { pid: 3, team: 1, name: "private3", color: null }] };
    const data: CoachPreviewData = { ...observations, position_summary: {
      through: "10:00", scouting: { your_team: sight, opposing_team: sight },
      fights: [{ battle: 1, at: ["6:39", "6:45", "6:51"],
        your_team: { nearby_counts: [0, 5, 5], approached: 4, moved_away: 2 },
        opposing_team: { nearby_counts: [0, 6, 8], approached: 3, moved_away: 1 } }],
    } };
    const html = renderToStaticMarkup(createElement(MatchEvidence, {
      game, pid: 1, locale: "ru", onTime: () => undefined, data,
    }));
    expect(html).toContain("Перейти к моменту 4:19");
    expect(html).toContain("Перейти к моменту 7:16");
    expect(html).toContain("Перейти к моменту 6:45");
    expect(html).toContain("<b>5</b> / <b>6</b>");
    expect(html).not.toContain("<b>44</b> / <b>60</b>");
    expect(html).not.toContain("private");
  });
});
