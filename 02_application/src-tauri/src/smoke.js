(async () => {
  for (let i = 0; i < 100 && !window.sc2Assistant; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  const native = (command, payload = null) => window.__TAURI_INTERNALS__.invoke("dispatch", { command, payload });
  const find = (selector) => document.querySelector(selector);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (condition, message, timeout = 5000) => {
    const deadline = performance.now() + timeout;
    while (!await condition()) {
      if (performance.now() > deadline) throw Error(message + " (" + innerWidth + "x" + innerHeight + ")");
      await pause(25);
    }
  };
  async function navigate(view, selector) {
    const button = find('.nav-item[data-view="' + view + '"]');
    if (!button) throw Error("Missing navigation to " + view);
    button.click();
    await waitFor(() => find(selector), "Missing " + selector);
  }
  const overflow = new Set();
  function checkLayout(screen) {
    for (const node of document.querySelectorAll([
      ".window-titlebar", ".feedback-open", ".feedback-dialog", ".feedback-body",
      ".app-frame", ".app-shell", ".sidebar", ".nav-list", ".top-bar", ".content-area", ".workspace",
      ".primary-panel", ".secondary-panel", ".race-profile", ".race-profile-right", ".profile-identity",
      ".list-controls", ".tab-switcher", ".match-details", ".settings-tab-panel", ".settings-layout",
      ".settings-form", ".diagnostics-layout", ".diagnostics-panel", ".analysis-view",
      ".review-scroll", ".analysis-intro", ".replay-source", ".recent-replays", ".viewer-layout", ".replay-board",
      ".analysis-header", ".position-control", ".fog-options", ".fog-switch", ".fog-perspective", ".map-view-controls",
      ".analysis-settings", ".cache-kinds", ".cache-kind", ".cache-confirm", ".coach-fundamentals",
      ".build-arrivals", ".build-arrivals span", ".build-before", ".evidence-level", ".evidence-level dl", ".coach-preview", ".match-evidence", ".evidence-opening", ".evidence-opening li", ".evidence-table", ".evidence-scout", ".evidence-raw",
      ".info-replays", ".info-replays li",
      ".library-view", ".library-space", ".library-index", ".map-row", ".map-report", ".map-game",
      ".map-matchups", ".note-editor", ".note-pick", ".note-reader", ".build-plan", ".timeline-viewport", ".build-tools",
      ".note-table", ".note-groups", ".note-table-tools", ".build-players", ".copy-build-panel",
      ".match-details-actions", ".match-map-link", ".build-palette", ".build-sequence", ".build-detail", ".roster-counts", ".roster-player", ".roster-tile",
      ".replay-inspector", ".team-strip", ".team-values", ".resource-row", ".team-economy", ".roster-footer", ".roster-footer td", ".roster-footer th", ".roster-disclosure", ".roster-player", ".map-legend", ".replay-timeline", ".play-controls", ".battle-item",
      ".provider-list", ".provider-section", ".coach-sections", ".coach-preference-fields", ".usage-ledger", ".usage-filters", ".usage-table",
      ".coach-panel", ".coach-settings", ".coach-key-form", ".coach-input-row", ".coach-preferences", ".coach-prices", ".coach-run", ".replay-tabs", ".coach-settings-heading",
      ".profile-shortcuts", ".profile-stat-cards", ".profile-meta", ".identity-name", ".identity-mmr",
      ".opponent-title-row", ".bar-row", ".bar-label", ".stat-label", ".settings-tabs button", ".nav-item",
      ".list-pagination", ".race-tabs", ".race-label", ".opponent-title-main", ".match-details-actions",
      ".profile-history-popover", ".info-layout", ".profile-history-row", ".profile-history-button",
      ".profile-notes-button", ".profile-meta > div", ".race-profile-left", ".settings-row", ".form-actions",
    ].join(","))) {
      // FFA score strips intentionally scroll when comparing 3+ teams.
      if (node.matches(".team-strip") && node.querySelectorAll(".team-score").length > 2 &&
          getComputedStyle(node).overflowX === "auto") continue;
      if (node.clientWidth && node.scrollWidth > node.clientWidth + 2) {
        overflow.add(screen + " " + innerWidth + " " + node.classList[0] + " " + node.scrollWidth + "/" + node.clientWidth);
      }
    }
  }
  async function resize(width, height) {
    await native("smokeWindowSize", { width, height });
    await waitFor(() => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2,
      "Native window did not resize to " + width + "x" + height, 15000);
  }
  async function waitForViewport() {
    const size = await native("smokeWindowState");
    await waitFor(() => Math.abs(size.width - innerWidth) <= 2 && Math.abs(size.height - innerHeight) <= 2,
      "Viewport did not match native size " + size.width + "x" + size.height);
  }
  // Windows can update the native mode before the WebView receives its
  // resized viewport, especially after restoring a fullscreen window.
  async function settledViewport() {
    await waitForViewport();
    await pause(125);
    await waitForViewport();
  }
  async function checkWindowModes() {
    const bridge = window.sc2Assistant;
    await settledViewport();
    const start = await native("smokeWindowState");
    const compactAndRestore = async () => {
      find(".window-titlebar-controls button").click();
      await waitFor(() => find(".app-frame-compact .compact-exit-tab"), "Compact button did not switch modes");
      await waitForViewport();
      checkLayout("compact");
      find(".compact-exit-tab").click();
      await waitFor(() => !find(".app-frame-compact"), "Compact mode did not exit");
    };
    find(".window-maximize").click();
    await waitFor(async () => (await bridge.getWindowState()).maximized, "Maximize button failed");
    await settledViewport();
    await compactAndRestore();
    await settledViewport();
    if (!(await bridge.getWindowState()).maximized) throw Error("Compact mode lost maximized state");
    find(".window-titlebar-drag").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await waitFor(async () => !(await bridge.getWindowState()).maximized, "Double click did not restore window");
    await waitFor(() => Math.abs(start.width - innerWidth) <= 2 && Math.abs(start.height - innerHeight) <= 2,
      "Maximized window did not return to normal size", 15000);
    await settledViewport();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F11" }));
    await waitFor(() => find('.window-fullscreen[aria-pressed="true"]'), "F11 did not enter fullscreen");
    await settledViewport();
    await compactAndRestore();
    await waitFor(async () => (await bridge.getWindowState()).fullscreen && find('.window-fullscreen[aria-pressed="true"]'),
      "Compact mode lost fullscreen state");
    await settledViewport();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitFor(async () => !(await bridge.getWindowState()).fullscreen && find(".window-maximize"),
      "Escape did not leave fullscreen");
    await waitFor(() => Math.abs(start.width - innerWidth) <= 2 && Math.abs(start.height - innerHeight) <= 2,
      "Normal bounds were lost across window modes", 15000);
  }
  let missingLinkChecked = false;
  async function checkResponsiveViews() {
    await navigate("opponents", ".opponent-row");
    find(".opponent-row").click();
    await waitFor(() => find(".race-profile"), "Opponent profile missing");
    await checkWindowModes();
    await waitForViewport();
    const sizes = [
      [1469, 860], [2560, 1440], [1920, 1080], [1366, 768], [1280, 720],
      [1200, 650], [1199, 605], [1120, 700], [960, 640], [900, 620], [760, 520],
    ];
    for (const [width, height] of sizes) {
      await resize(width, height);
      for (const race of document.querySelectorAll(".race-tab")) {
        race.click();
        await waitFor(() => race.getAttribute("aria-selected") === "true", "Race tab did not switch");
        checkLayout(find(".race-profile").dataset.race);
      }
      if (find(".opponent-list").clientHeight < 44 || find(".race-profile-right").clientHeight < 125) {
        throw Error("Opponent card or list was clipped at " + width);
      }
    }
    find(".feedback-open").click();
    await waitFor(() => find(".feedback-dialog[open] .feedback-note"), "Feedback unavailable");
    if (find(".feedback-dialog button[type=submit]") || find(".feedback-dialog a") ||
        !find(".feedback-meta").textContent.includes(find('[data-view="opponents"]').textContent.trim()) ||
        document.activeElement !== find(".feedback-dialog textarea")) throw Error("Invalid offline feedback form");
    const previousHint = find(".feedback-dialog textarea").placeholder;
    find('.feedback-dialog input[value="idea"]').click();
    await waitFor(() => find(".feedback-dialog textarea").placeholder !== previousHint, "Feedback category did not change");
    checkLayout("feedback");
    const screenshot = document.createElement("canvas");
    screenshot.width = 2880;
    screenshot.height = 1620;
    const context = screenshot.getContext("2d");
    context.fillStyle = "#153752";
    context.fillRect(0, 0, 2880, 1620);
    const png = await new Promise(resolve => screenshot.toBlob(resolve, "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([png], "private.png", { type: "image/png" }));
    const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer });
    find(".feedback-dialog textarea").dispatchEvent(paste);
    await waitFor(() => find(".feedback-thumb img")?.naturalWidth === 2560, "Feedback preview missing");
    if (find(".feedback-thumb img").naturalHeight !== 1440 ||
        !find(".feedback-thumb img").src.startsWith("data:image/jpeg;base64,") ||
        find(".feedback-dialog").textContent.includes("private.png")) throw Error("Feedback preview retained original metadata");
    checkLayout("feedback screenshot");
    find(".feedback-thumb").click();
    await waitFor(() => find(".feedback-preview[open]"), "Full preview missing");
    find(".feedback-preview .feedback-close").click();
    find(".feedback-photo-actions button:nth-child(2)").click();
    await waitFor(() => !find(".feedback-thumb"), "Screenshot was not removed");
    find(".feedback-dialog header .feedback-close").click();
    await waitFor(() => !find(".feedback-dialog"), "Feedback did not close");
    find(".race-tab").click();
    await waitFor(() => find(".race-tab").getAttribute("aria-selected") === "true", "Could not return to first race");
    find(".profile-history-button").click();
    await waitFor(() => find(".profile-history-popover"), "Card history did not open");
    checkLayout("card-history");
    find(".profile-history-button").click();
    find(".window-titlebar-controls button").click();
    await waitFor(() => find(".compact-exit-tab"), "Compact button did not switch modes at minimum size");
    await resize(620, 360);
    checkLayout("compact-minimum");
    find(".compact-exit-tab").click();
    await waitFor(() => !find(".app-frame-compact"), "Minimum-size compact mode did not exit");
    await waitForViewport();
    document.querySelectorAll('.secondary-panel [role="tab"]')[1].click();
    await waitFor(() => find(".match-row-body"), "Missing history row");
    find(".match-row-body").click();
    await waitFor(() => find(".match-details .reveal-replay"), "Missing reveal replay action");
    if (find(".reveal-replay").disabled) throw Error("History entry lost its replay link");
    const match = (await window.sc2Assistant.listMatches()).items[0].match;
    if (match.replayPath?.endsWith("Missing, test selection (01).SC2Replay")) {
      find(".reveal-replay").click();
      await waitFor(() => find(".replay-error"), "Missing replay feedback was not shown");
      missingLinkChecked = find(".replay-error").textContent.includes("Реплей не найден") && !find(".reveal-replay").disabled;
      if (!missingLinkChecked) throw Error("Incorrect error or stuck replay action");
    }
    checkLayout("history");
    if (missingLinkChecked) {
      find(".analyze-replay").click();
      await waitFor(() => find(".analysis-view:not([hidden]) .replay-warning")?.textContent.includes("Реплей не найден"), "Missing analysis replay feedback");
    }
    await navigate("match", ".workspace-current-match");
    checkLayout("match");
    await navigate("info", ".info-layout");
    checkLayout("info");
    if (!window.sc2Assistant.analysis) throw Error("Analysis bridge missing");
    await navigate("analysis", ".analysis-view:not([hidden])");
    if (!find("#analysis-heading") || !find(".open-replay")) throw Error("Missing analysis controls");
    checkLayout("analysis");
    return sizes;
  }
  async function checkLibrary(restarted) {
    const api = window.sc2Assistant.notebook;
    const historyBuild = (await window.sc2Assistant.listMatches()).items.find(item => item.match.id === "m2");
    const set = (selector, value) => {
      const field = find(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),"value").set.call(field, value);
      field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input",{bubbles:true}));
    };
    const click = async selector => {
      await waitFor(() => find(selector) && !find(selector).disabled, "Missing " + selector);
      find(selector).click();
      await pause(40);
    };
    await navigate("maps", ".map-report");
    const row = () => [...document.querySelectorAll(".map-row")].find(n => n.textContent.includes('Map, "A" & B'));
    if (!row() || !find('.map-game[data-match="m1"]')) throw Error("Match not grouped by map");
    if (restarted) {
      if (row().dataset.pinned !== "true" || row().dataset.struck !== "true") throw Error("Map markers lost on restart");
      const entries = await api.list();
      if (entries.length !== (historyBuild ? 5 : 4) || !entries.some(entry => entry.content.kind==="build" &&
        entry.content.steps[0]?.item === "Barracks" && entry.content.steps[0]?.second===45))
        throw Error("Build timeline lost on restart");
    }
    for (const selector of [".map-pin",".map-veto"]) {
      const button = row().querySelector(selector);
      button.click();
      await waitFor(() => !button.disabled && button.getAttribute("aria-pressed")===String(!restarted), "Map marker was not toggled");
    }
    checkLayout("maps");
    await click(".map-game");
    await waitFor(() => find(".match-details"), "Map did not navigate to match statistics");
    await click(".match-details .match-map-link");
    await waitFor(() => find('.map-game[data-match="m1"]'),"Clicking map in history did not open that map");
    await click(".map-summary button");
    if (!restarted) {
      await waitFor(() => find(".note-editor textarea"),"Map editor missing");
      set(".note-editor textarea","Check this route");
      await click(".save-note");
    }
    await waitFor(() => find(".note-reader .note-body")?.textContent === "Check this route","Saved map note not shown");
    await click(".note-reader .library-heading:nth-child(2) button");
    await waitFor(() => find('.map-game[data-match="m1"]'),"Map note did not return to its games");
    await navigate("notes",'.library-view:not([hidden]) .notebook');
    await click('button[data-group="player"]');
    if (!find(".note-pick") || !find(".player-memo")) throw Error("Existing opponent notes not shown");
    checkLayout("notebook");
    if (!restarted) {
      // A general note and a race note share a player, but have independent indices.
      const memo = text => [...document.querySelectorAll(".player-memo")].find(node =>
        node.querySelector(".note-body")?.textContent === text);
      await click(".create-note");
      set(".note-inputs select","o1");
      await pause(40);
      set(".note-inputs label:last-child select","Unknown");
      set(".note-editor textarea","Check general note");
      await click(".save-note");
      await waitFor(() => memo("Check general note"), "Player note missing after creation");
      memo("Check general note").querySelector(".lib-actions button").click();
      await waitFor(() => find(".note-editor textarea"),"No player note editor");
      set(".note-editor textarea","General note updated");
      await click(".save-note");
      await waitFor(() => memo("General note updated"),"Player note missing after edit");
      memo("General note updated").querySelector(".lib-danger").click();
      await waitFor(() => memo("General note updated")?.querySelector(".lib-danger:not([aria-label])"),
        "No player note removal confirmation");
      memo("General note updated").querySelector(".lib-danger").click();
      await waitFor(() => !memo("General note updated") && memo("native smoke note"),
        "Deleting a general note changed the race notes");
    }
    await click('button[data-group="note"]');
    if (!restarted) {
      await click(".create-note");
      await click(".save-note");
      await waitFor(() => find(".note-reader"),"An empty scratch note was rejected");
      await click(".create-table");
      set(".note-inputs input","Scout table");
      await pause(40);
      set('[data-header="0"]',"Time");
      await pause(40);
      set('[data-header="1"]',"Разведка");
      await pause(40);
      await click(".add-col");
      await click(".add-row");
      await waitFor(()=>find('[data-cell="6-4"]'),"New row or column missing");
      find('[data-header="4"]').focus();
      set('[data-header="4"]',"Timing");
      await pause(40);
      // A named but otherwise empty column still asks for confirmation.
      await click('button[data-remove="col"]');
      await click('.sheet-confirm .lib-button:first-of-type');
      set('[data-cell="6-4"]',"00:45");
      await pause(40);
      set('[data-cell="1-1"]',"Probe");
      await pause(40);
      checkLayout("table");
      await click(".save-note");
    }
    await waitFor(() => find(".note-reader .note-table")?.textContent.includes("00:45"),"Saved table lost time format");
    const headers = [...document.querySelectorAll(".note-reader thead th[scope=col]")].map(h => h.textContent);
    if (JSON.stringify(headers) !== JSON.stringify(["Time","Разведка","C","D","Timing"]))
      throw Error("Stored column names or fallback letters missing");
    const free = (await api.list()).map(n => n.content).filter(n => n.kind==="note");
    if (free.length!==2 || !free.some(n => !n.table && !n.title && !n.text)
        || !free.some(n => n.headers?.[4]==="Timing" && n.table?.[1][1]==="Probe" && n.table?.[6][4]==="00:45")) throw Error("Scratch notes did not persist");
    await click('button[data-group="build"]');
    if (restarted) {
      const manual = [...document.querySelectorAll(".note-pick")].find(b => b.textContent.includes("Timed build"));
      if (!manual) throw Error("Saved manual build missing");
      manual.click();
    }
    if (!restarted) {
      await click(".create-note");
      set(".note-editor .note-inputs input", "Timed build");
      set(".note-editor .note-inputs select", "Terran");
      const ticks = () => [...document.querySelectorAll(".ruler-minute:first-child .ruler-tick")];
      const seconds = () => ticks().filter(t => t.firstElementChild.offsetWidth).map(t => t.dataset.seconds).join(",");
      if (ticks().length !== 3 || seconds() !== "30") throw Error("Missing half-minute label");
      const mark = ticks()[0].getBoundingClientRect();
      find(".build-track").dispatchEvent(new MouseEvent("click", {
        bubbles:true, clientX:Math.round(mark.left), clientY:Math.round(mark.top+15)
      }));
      await waitFor(() => find(".build-time-input input").value==="0:15", "Ruler click missed 15 seconds");
      await click(".build-zoom button:first-child");
      if (ticks().length !== 3 || seconds() !== "") throw Error("Crowded compact ruler");
      await click(".build-zoom button:last-child");
      await click(".build-zoom button:last-child");
      if (seconds() !== "15,30,45") throw Error("Expanded ruler missing quarter minutes");
      await click(".build-zoom button:first-child");
      await click(".build-palette .library-choice button:nth-child(2)");
      await click('[data-item="Barracks"]');
      await waitFor(() => find('.build-sequence button[aria-pressed="true"] time')?.dataset.second === "15"
        && find(".build-time-input input")?.value === "0:15", "Barracks not selected at the ruler cursor");
      const time = find(".build-time-input input");
      time.focus();
      await waitFor(() => document.activeElement === time, "Build time did not receive focus");
      set(".build-time-input input", "0:45");
      await pause(25);
      if (time.value !== "0:45" || document.activeElement !== time) throw Error("Build time input lost before blur");
      time.blur();
      await waitFor(() => find(".build-sequence time")?.dataset.second==="45","Build time entry failed");
      await navigate("match",".workspace-current-match");
      await navigate("notes",'.library-view:not([hidden]) .note-editor');
      if (find(".note-editor .note-inputs input").value !== "Timed build") throw Error("Unsaved build was lost on navigation");
      await click(".build-palette .library-choice button:nth-child(3)");
      await waitFor(()=>find('[data-item="TerranInfantryWeaponsLevel3"] .unit-icon'),"Missing upgrade palette");
      await click(".new-step");
      await waitFor(() => document.activeElement === find(".build-time-input input") && !find(".new-step"), "No keyboard entry for next step");
      set(".build-time-input input","21:09");
      await pause(25);
      find(".build-time-input input").blur();
      await pause(25);
      await click('[data-item="TerranInfantryWeaponsLevel3"]');
      await waitFor(() => find(".build-sequence button:last-child time")?.dataset.second==="1269"
        && find(".build-axis").scrollLeft>0, "Adding a late upgrade did not reveal the step");
      const grip = find(".timeline-grip");
      const axis = find(".build-axis");
      const previousLeft = axis.scrollLeft;
      grip.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Home"}));
      await waitFor(() => axis.offsetHeight === Number(grip.getAttribute("aria-valuemin")), "Timeline did not shrink");
      await click(".timeline-expand");
      await waitFor(() => axis.offsetHeight === Number(grip.getAttribute("aria-valuemax")), "Timeline did not expand");
      if (Math.abs(axis.scrollLeft - previousLeft)>1) throw Error("Resizing lost the current time");
      grip.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));
      await pause(60);
      checkLayout("timeline");
      await click(".save-note");
    }
    await waitFor(() => find(".note-reader .build-sequence time")?.dataset.second==="45","Build not restored");
    await waitFor(() => find(".note-reader .build-sequence button:last-child time")?.dataset.second==="1269",
      "Adding a new step overwrote the first one");
    if (find(".note-reader .placed")?.dataset.end!=="91" || !find(".note-reader .build-duration"))
      throw Error("Barracks did not reserve 46 seconds");
    checkLayout("build");
    if (historyBuild) {
      if (!restarted) {
        await navigate("maps",".map-report");
        // Navigation to Analysis in the previous test auto-opens the latest
        // replay. Let that independent request finish before taking a baseline.
        const selection = async () => {
          const { status, id, matchId, startedAt } = await window.sc2Assistant.analysis.status();
          return { status, id, matchId, startedAt };
        };
        await waitFor(async () => (await selection()).status !== "processing", "Last analysis still loading", 30000);
        const before = await selection();
        const select = [...document.querySelectorAll(".map-pick")].find(b => b.textContent.includes("Build copy"));
        if (!select) throw Error("Build import map missing");
        select.click();
        await click('.map-game[data-match="m2"]');
        await click(".add-match-build");
        await waitFor(() => find(".build-players button:enabled") || find(".copy-build-error"), "No build candidates", 30000);
        const choices = [...document.querySelectorAll(".build-players button:enabled")];
        if (choices.length < 2) throw Error("Missing production for either player " + (find(".copy-build-error")?.textContent ?? ""));
        checkLayout("choose-build");
        const owner = choices.at(-1).querySelector("strong").firstChild.textContent;
        choices.at(-1).click();
        await waitFor(() => find(".library-view:not([hidden]) .note-reader h2")?.textContent.startsWith(owner),
          "Wrong copied player or build not opened");
        if (!find(".note-reader .build-duration") || !find(".note-reader h2").textContent.includes("Build copy"))
          throw Error("Copied plan lacks production or match name");
        checkLayout("copied-build");
        const grip = find(".timeline-grip");
        const axis = find(".build-axis");
        const normal = axis.offsetHeight;
        if (normal < Number(grip.getAttribute("aria-valuemax"))) {
          await click(".timeline-expand");
          await waitFor(() => axis.offsetHeight > normal, "Imported timeline failed to grow");
          await pause(80);
          const panel = axis.closest(".library-panel");
          const controlsVisible = () => grip.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom + 1 &&
            find(".timeline-heading").getBoundingClientRect().top >= panel.getBoundingClientRect().top - 1;
          await waitFor(controlsVisible, "Expanded timeline controls out of reach");
          const tall = axis.offsetHeight;
          const previousHeight = panel.style.height;
          grip.focus({preventScroll:true});
          panel.style.height = "255px";
          await waitFor(() => axis.offsetHeight < tall && controlsVisible(), "Timeline grip lost after shrinking the window");
          panel.style.height = previousHeight;
          await waitFor(() => axis.offsetHeight === tall && controlsVisible(), "Preferred timeline size not restored");
          await click(".timeline-expand");
          await waitFor(() => axis.offsetHeight === normal, "Timeline did not reset");
        }
        const sequence = () => [...document.querySelectorAll(".build-sequence time")];
        const approximate = sequence().findIndex(t => t.textContent.includes("≈"));
        await click(".note-reader .lib-actions button");
        if (approximate >= 0) {
          await click(".build-sequence button:nth-child("+(approximate+1)+")");
          const field = find(".build-duration-edit input");
          const first = field.value;
          field.focus();
          set(".build-duration-edit input", String(Number(first)+1));
          await pause(40);
          field.blur();
          await waitFor(() => !sequence()[approximate]?.textContent.includes("≈"),"Retimed order still marked as inferred");
          field.focus();
          set(".build-duration-edit input", first);
          await pause(40);
          field.blur();
          await pause(40);
        }
        set(".note-inputs input","Copied opening");
        set(".note-copy textarea","Test timing");
        await pause(50);
        await click(".save-note");
        await waitFor(() => find(".note-reader .note-body")?.textContent==="Test timing", "Copied plan not editable");
        const after = await selection();
        if (JSON.stringify(after)!==JSON.stringify(before))
          throw Error("Build import changed selected replay " + JSON.stringify({before,after}));
      }
      const saved = (await api.list()).find(n => n.content.title==="Copied opening")?.content;
      if (saved?.text!=="Test timing" || !saved.steps.some(s => s.duration>0)) throw Error("Copied plan missing after save");
    }
    if (overflow.size) throw Error("Horizontal overflow: " + [...overflow].join(", "));
  }
  async function changeInterfaceLanguage(from, to) {
    const api = window.sc2Assistant;
    const initial = (await api.getSettings()).settings;
    if (initial.language !== from) throw Error("Interface language did not survive restart");
    await waitFor(() => find('.nav-item[data-view="settings"]'), "Settings unavailable at startup");
    await navigate("settings", ".settings-tabs");
    find(".settings-tabs [role=tab]").click();
    const input = find('select[name="language"]');
    await waitFor(() => input.clientHeight && input.value === from && document.documentElement.lang === from,
      "Profile did not restore interface language " + from);
    input.value = to;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => document.documentElement.lang === to, "Interface did not switch in place");
    const form = input.closest("form");
    form.querySelector('button[type="submit"]').click();
    await waitFor(() => form.querySelector(".form-status"), "Saving interface language timed out");
    const saved = (await api.getSettings()).settings;
    if (saved.language !== to || JSON.stringify(saved.voice) !== JSON.stringify(initial.voice))
      throw Error("Interface language save failed or changed speech settings");
  }
  // Optional native check. Exercise the packaged models and local URI protocol
  // through WebView2, but disconnect each buffer before it can reach the speakers.
  async function checkSpeech() {
    const original = AudioBufferSourceNode.prototype.start;
    const heard = [];
    const status = () => find(".voice-runtime-status-value")?.dataset.kind;
    AudioBufferSourceNode.prototype.start = function (...args) {
      this.disconnect();
      const samples = this.buffer.getChannelData(0);
      if (this.buffer.duration > 0.1 && samples.every(Number.isFinite) && samples.some(v => Math.abs(v) > 0.02))
        heard.push(this.buffer.duration);
      original.apply(this, args);
    };
    async function verifySpeech(button, label) {
      const before = heard.length;
      button.click();
      await waitFor(() => status() === "error" || (status() === "ready" && heard.length > before),
        "No speech playback for " + label, 40000);
      if (status() === "error") throw Error(label + " " + find(".voice-runtime-status").title);
      find(".voice-stop").click();
      await pause(40);
    }
    try {
      for (const language of ["ru", "en", "de"]) {
        const model = find("#voice-model-" + language);
        if (model.options.length !== (language === "de" ? 1 : 2)) throw Error("Unexpected voice count for " + language);
        for (const option of model.options) {
          if (option.disabled) throw Error("Missing local model " + option.value);
          model.value = option.value;
          model.dispatchEvent(new Event("change", { bubbles: true }));
          await pause(40);
          await verifySpeech(model.parentElement.querySelector(".voice-listen"), option.value);
        }
      }
      // A Latin nickname previously exhausted eSpeak's heap in the next RU sentence.
      find('.voice-languages [data-language="ru"]').click();
      const field = find(".voice-test-text textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field,
        "Противник обнаружен. Nova. Раса — зерг. Рейтинг — 4250. Проверь SCV.");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await waitFor(() => !find(".voice-test-text button").disabled, "Test text unavailable");
      await verifySpeech(find(".voice-test-text button"), "Russian with a Latin nickname");
    } finally {
      find(".voice-stop").click();
      AudioBufferSourceNode.prototype.start = original;
    }
  }
  async function checkSettingsTabs(restarted, checkVoices) {
    await navigate("settings", ".settings-tabs");
    const tabs = [...document.querySelectorAll('.settings-tabs [role="tab"]')];
    const [profile, diagnostics, voice, analysis, coach] = tabs;
    const panel = (tab) => document.getElementById(tab.getAttribute("aria-controls"));
    const selected = (tab) => tab.getAttribute("aria-selected") === "true" && tab.tabIndex === 0 && panel(tab).clientHeight > 0;
    if (tabs.length !== 5 || !panel(analysis).hidden || !panel(coach).hidden || !selected(profile) || !panel(voice).hidden || !panel(diagnostics).hidden) {
      throw Error("Expected player profile, diagnostics, voice, analysis and AI Coach tabs");
    }
    checkLayout("profile");
    const jump = panel(profile).querySelector("#auto-switch-current-match");
    if (!jump || jump.checked === restarted) throw Error("Unexpected Current Match preference on startup");
    jump.click();
    await waitFor(() => jump.checked === restarted, "Could not change Current Match preference");
    const language = panel(profile).querySelector('select[name="language"]');
    language.value = "de";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => diagnostics.textContent === "Diagnose" && document.documentElement.lang === "de", "German tabs unavailable");
    checkLayout("profile-de");
    voice.click();
    await waitFor(() => selected(voice) && find("#voice-model-de")?.value === "de_DE-kerstin-medium", "Missing German speech");
    checkLayout("voice-de");
    profile.click();
    await waitFor(() => selected(profile), "Profile not visible");
    language.value = "en";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => voice.textContent === "Voice Assistant", "Tab labels did not follow draft language");
    diagnostics.click();
    await waitFor(() => selected(diagnostics) && find(".diagnostics-layout").clientHeight, "Diagnostics did not open");
    checkLayout("diagnostics");
    diagnostics.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await waitFor(() => selected(voice) && document.activeElement === voice && find(".voice-settings-layout").clientHeight,
      "Could not open voice settings by keyboard");
    checkLayout("voice");
    const voiceEnabled = panel(voice).querySelector('input[type="checkbox"]');
    voiceEnabled.click();
    await waitFor(() => voiceEnabled.checked, "Cannot change voice draft");
    voice.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await waitFor(() => selected(profile) && document.activeElement === profile, "Could not return to profile by keyboard");
    if (language.value !== "en" || !language.isConnected || !panel(voice).hidden) throw Error("Profile draft was reset");
    const beforeSave = (await window.sc2Assistant.getSettings()).settings;
    if (beforeSave.language !== "ru" || (beforeSave.autoSwitchToCurrentMatch ?? true) === restarted)
      throw Error("Draft persisted before saving");
    if (jump.checked !== restarted) throw Error("Profile draft lost the Current Match preference");
    language.value = "ru";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => diagnostics.textContent === "Диагностика", "Could not switch back to Russian");
    panel(profile).querySelector('button[type="submit"]').click();
    await waitFor(() => panel(profile).querySelector(".form-status"), "Saving profile did not finish");
    if (panel(profile).querySelector(".form-status.error")) throw Error("Could not save player profile");
    if ((await window.sc2Assistant.getSettings()).settings.autoSwitchToCurrentMatch !== restarted)
      throw Error("Could not save Current Match preference");
    voice.click();
    await waitFor(() => selected(voice), "Voice panel did not reopen");
    if (!voiceEnabled.checked || (await window.sc2Assistant.getSettings()).settings.voice.enabled) {
      throw Error("Saving the profile reset or saved unrelated voice edits");
    }
    checkLayout("voice-ru");
    voiceEnabled.click();
    await waitFor(() => !voiceEnabled.checked, "Cannot disable automatic announcements");
    if (restarted) {
      if (!find('.voice-languages [data-language="en"][aria-pressed="true"]'))
        throw Error("Independent speech language was lost on restart");
      if (checkVoices && (find("#voice-model-ru").value !== "ru_RU-irina-medium" || find("#voice-model-en").value !== "en_US-glados" || find("#voice-model-de").value !== "de_DE-kerstin-medium"))
        throw Error("Voice choices were lost on restart");
    } else if (checkVoices) {
      await checkSpeech();
    }
    const mode = restarted ? "auto" : "en";
    find('.voice-languages [data-language="' + mode + '"]').click();
    await waitFor(() => find('.voice-languages [data-language="' + mode + '"][aria-pressed="true"]'),
      "Cannot change speech language independently");
    find('.voice-console button[type="submit"]').click();
    await waitFor(async () => {
      const current = (await window.sc2Assistant.getSettings()).settings;
      return current.language === "ru" && !current.voice.enabled && current.voice.languageMode === mode;
    }, "Voice save changed the interface language or did not persist");
    diagnostics.click();
    await waitFor(() => selected(diagnostics), "Diagnostics panel did not reopen");
    checkLayout("diagnostics-ru");
    analysis.click();
    await waitFor(() => selected(analysis) && find("#auto-refine-positions") && find(".cache-kind b").textContent!=="—", "Analysis controls missing");
    const auto = find("#auto-refine-positions");
    if (auto.checked === restarted) throw Error("Unexpected background preference on startup");
    auto.click();
    await waitFor(async () => !auto.disabled && (await window.sc2Assistant.getSettings()).settings.autoRefinePositions === restarted,
      "Automatic refinement toggle did not persist");
    if (auto.checked !== restarted) throw Error("Automatic refinement switch reverted");
    const stored = await window.sc2Assistant.analysis.cache();
    if (stored.coach.count || stored.coach.bytes || stored.positions.active) throw Error("Unexpected activity in smoke profile");
    let invalidTarget = false;
    try { await native("clearAnalysisCache", "all-files"); } catch { invalidTarget = true; }
    if (!invalidTarget) throw Error("Unknown cache target accepted");
    checkLayout("analysis-settings");
    const settingsSize = [innerWidth,innerHeight];
    await resize(760,520);
    checkLayout("analysis-settings-compact");
    await resize(...settingsSize);
    coach.click();
    await waitFor(() => selected(coach) && find("#coach-key") && !find("#coach-key").disabled, "Key settings did not load");
    const previousWindow = [innerWidth, innerHeight];
    await resize(760,520);
    checkLayout("coach-compact");
    await resize(...previousWindow);
    checkLayout("coach-ru");
    const api = window.sc2Assistant.analysis;
    const initial = await api.keyStatus();
    if (!initial.offline || initial.state !== "empty" || find("#coach-key").type !== "password") throw Error("Expected an empty, offline key store");
    if (restarted && (initial.model !== "gpt-6.1-terra" || initial.language !== "de")) {
      throw Error("Coaching preferences did not survive a restart");
    }
    const selectOption = (selector, value) => {
      const field = find(selector);
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles:true }));
    };
    if (!initial.models.some(m => m.id === "gpt-6.1-terra") || !initial.models.some(m => m.id === "gpt-6-luna")
        || !initial.models.some(m => m.id === "gpt-6.2-sol")
        || !initial.models.some(m => m.id === "gpt-6.3-astra" && m.provider === "openai")
        || !initial.models.some(m => m.id === "openrouter:openai/gpt-6.3-astra" && m.provider === "openrouter")
        || find("#coach-language").options.length !== 3)
      throw Error("Missing model or answer language");
    let invalid = false;
    try { await api.saveCoachPreferences("untrusted", "en"); } catch { invalid = true; }
    if (!invalid) throw Error("An arbitrary model was accepted");
    selectOption("#coach-model", "gpt-6.1-terra");
    const answerLanguage = restarted ? "en" : "de";
    selectOption("#coach-language", answerLanguage);
    find(".coach-preferences button").click();
    await waitFor(() => find(".coach-preferences .success"), "Could not save coaching preferences");
    const saved = await api.keyStatus();
    if (saved.model !== "gpt-6.1-terra" || saved.language !== answerLanguage || saved.state !== "empty") throw Error("Model and language were not independent from key storage");
    const fake = "sk-test-" + crypto.randomUUID();
    find("#coach-key").value = fake;
    find(".coach-key-form button[type=submit]").click();
    await waitFor(() => find(".key-indicator")?.dataset.state === "saved" && !find("#coach-key").disabled, "Test key was not saved");
    if (find("#coach-key").value || JSON.stringify(await window.sc2Assistant.getSettings()).includes(fake)) throw Error("Key exposed in general settings");
    find("#coach-key").value = "sk-draft-" + crypto.randomUUID();
    find("#coach-key").dispatchEvent(new Event("input",{bubbles:true}));
    await waitFor(() => !find(".coach-remove button") && find(".coach-key-form .provider-note"), "Draft credential did not suspend saved-key actions");
    diagnostics.click();
    await waitFor(() => !find("#coach-key"), "Credential input remained mounted");
    coach.click();
    await waitFor(() => find(".key-indicator")?.dataset.state === "saved", "Key status did not survive re-opening settings");
    if (find("#coach-key").value) throw Error("Test key returned to WebView");
    if (find("#coach-model").value !== "gpt-6.1-terra" || find("#coach-language").value !== answerLanguage) throw Error("Settings reverted");
    find(".coach-remove button").click();
    await waitFor(() => find(".coach-remove span"), "Missing removal confirmation");
    find(".coach-remove button").click();
    await waitFor(() => find(".key-indicator")?.dataset.state === "empty", "Could not remove test credential");
    // In this isolated profile the native dispatcher refuses network requests,
    // including the metadata probe. Exercise the real key store and controls.
    if (Object.keys(initial.providers).length !== 6 || Object.values(initial.providers).some(s => s !== "empty")) {
      throw Error("Unexpected credential in a test profile");
    }
    const addProvider = async (id, prefix) => {
      const field = find("#coach-key");
      field.value = fake;
      const button = find('.provider-list [data-provider="' + id + '"]');
      button.click();
      await waitFor(() => button.getAttribute("aria-pressed") === "true" && find("#coach-key") !== field, "Provider did not switch");
      if (find("#coach-key").value) throw Error("Secret crossed provider boundaries");
      const secret = prefix + crypto.randomUUID();
      find("#coach-key").value = secret;
      find(".coach-key-form button[type=submit]").click();
      await waitFor(() => button.dataset.key === "saved" && !find("#coach-key").disabled, "Test provider key missing");
      if (find("#coach-key").value || JSON.stringify(await api.keyStatus()).includes(secret)) throw Error("Key returned by provider status");
    };
    await addProvider("anthropic", "sk-ant-api03-");
    await addProvider("openrouter", "sk-or-v1-");
    if (find("#coach-model option[value^='qwen:']") || find("#coach-model optgroup[label='Claude']") == null ||
        !find(".router-catalog button")?.disabled || !find(".coach-input-row button[type=button]")?.disabled) {
      throw Error("Offline controls or connected service filtering failed");
    }
    const route = find('#coach-model option[value^="openrouter:"]').value;
    const direct = find('#coach-tag-model option[value^="anthropic:"]').value;
    selectOption("#coach-model", route);
    selectOption("#coach-tag-model", direct);
    find(".coach-preferences button").click();
    await waitFor(() => find(".coach-preferences .success"), "Separate review and tag models were not saved");
    if (document.querySelectorAll(".coach-prices").length !== 2) throw Error("The separate tag price is missing");
    const scoped = await api.keyStatus();
    if (scoped.state !== "saved" || scoped.providers.anthropic !== "saved" || scoped.model !== route || scoped.tagModel !== direct) {
      throw Error("Independent provider preferences were lost");
    }
    for (const action of [() => api.checkKey("openrouter"), () => api.refreshRouterModels()]) {
      let denied = false;
      try { await action(); } catch (reason) { denied = String(reason).includes("coach_offline"); }
      if (!denied) throw Error("Network action was allowed in offline mode");
    }
    await resize(760,520);
    checkLayout("coach-router-compact");
    find(".coach-sections button:last-child").click();
    await waitFor(() => find(".usage-ledger .usage-empty"), "Usage view should be empty");
    checkLayout("usage-compact");
    if ((await api.coachUsage("month")).length) throw Error("Storing a key recorded billable usage");
    await resize(...previousWindow);
    checkLayout("usage");
    find(".coach-sections button:first-child").click();
    await waitFor(() => find("#coach-key") && find("#coach-model").value === route, "Selected route did not persist");
    for (const id of ["openrouter", "anthropic"]) {
      const button = find('.provider-list [data-provider="' + id + '"]');
      button.click();
      await waitFor(() => button.getAttribute("aria-pressed") === "true" && find(".coach-remove button"), "Missing service removal");
      find(".coach-remove button").click();
      await waitFor(() => find(".coach-remove span"), "Missing service confirmation");
      find(".coach-remove button").click();
      await waitFor(() => button.dataset.key === "empty" && !find("#coach-key").disabled, "Service key not removed");
    }
    selectOption("#coach-model", "gpt-6.1-terra");
    selectOption("#coach-tag-model", "");
    find(".coach-preferences button").click();
    await waitFor(() => find(".coach-preferences .success"), "Could not return to defaults");
    const defaults = await api.keyStatus();
    if (defaults.model !== "gpt-6.1-terra" || defaults.tagModel !== null ||
        Object.values(defaults.providers).some(state => state !== "empty")) throw Error("Smoke state not restored");
    if (overflow.size) throw Error("Horizontal overflow: " + [...overflow].join(", "));
  }
  // Only an explicit debug smoke with both the fixture path and local SC2
  // option can run a simulation. Verify cancellation, cache reuse and seeking.
  async function checkPositions(api, data, canvas, slider) {
    const initial = await api.positionStatus(data.id);
    if (initial.status === "unavailable") return null;
    const cached = initial.status === "ready";
    if (!cached) {
      if (initial.status !== "idle" || canvas.dataset.tracking !== "tracker") throw Error("Unexpected automatic SC2 start");
      await waitFor(() => find('[data-positions="idle"]'), "Missing refinement button");
      find('[data-positions="idle"]').click();
      await waitFor(() => find('[data-positions="running"] button, [data-positions="error"]'), "Cancel is missing");
      await pause(500);
      const current = await api.positionStatus(data.id);
      if (current.status === "error" && current.code === "game_build" && current.build) {
        await waitFor(() => find(".replay-warning")?.textContent.includes(String(current.build)), "Missing local build information");
        if (document.querySelectorAll(".replay-warning button").length !== 1) throw Error("Unexpected action for a missing build");
        if (canvas.dataset.tracking !== "tracker") throw Error("Missing version removed tracker playback");
        checkLayout("missing SC2 build");
        find(".replay-warning > button").click();
        await waitFor(() => !find(".replay-warning"), "Notice should be dismissible");
        return { missingBuild: current.build };
      }
      find('[data-positions="running"] button')?.click();
      await waitFor(() => find('[data-positions="idle"]'), "Calculation did not cancel", 15000);
      if ((await api.positionStatus(data.id)).status !== "idle") throw Error("Cancellation published a partial result");
      find('[data-positions="idle"]').click();
    }
    const before = slider.value;
    await waitFor(async () => {
      if (find('[data-positions="error"]')) throw Error("Position calculation: " + JSON.stringify(await api.positionStatus(data.id)));
      if (find('[data-positions="ready"]') && canvas.dataset.tracking === "sc2") return true;
      await pause(200);
      return false;
    }, "Dense coordinates were not applied to the map", cached ? 20000 : 900000);
    if (slider.value !== before) throw Error("Applying SC2 positions moved the playback clock");
    const bytes = await api.positions(data.id);
    const info = new DataView(bytes);
    if (info.getUint32(4,true)!==data.elapsed_gameloops || !info.getUint32(12,true)) throw Error("Invalid position data");
    checkLayout("positions");
    return { cached, frames: info.getUint32(8,true), tracks: info.getUint32(12,true), bytes:bytes.byteLength };
  }

  async function checkPlayback(background) {
    await navigate("analysis", ".analysis-view:not([hidden])");
    await waitFor(() => find(".map-surface canvas")?.width > 0 && find(".map-surface")?.dataset.terrain !== "pending",
      "Replay canvas or map was not ready", 22000);
    const canvas = find(".map-surface canvas");
    if (background.status === "ready" && !find(".map-surface > img")?.naturalWidth) throw Error("Validated map was not displayed");
    const slider = find(".scrubber input");
    if (!slider || Number(slider.max) < 1) throw Error("Missing replay clock");
    for (const [w,h] of [[760,520],[960,640],[1280,720],[1920,1080],[1469,860]]) {
      await resize(w,h);
      await waitFor(() => Math.abs(canvas.width / Math.min(devicePixelRatio,3) - canvas.clientWidth) <= 1, "Canvas resolution did not follow window");
      if (canvas.clientHeight < 110 || canvas.clientWidth < 220 || find(".analysis-view").scrollHeight > find(".analysis-view").clientHeight + 2)
        throw Error("Collapsed or clipped replay layout at " + w + "x" + h + " canvas " + canvas.clientWidth + "x" + canvas.clientHeight);
      checkLayout("playback");
    }
    const seek = fraction => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(slider,String(Math.round(Number(slider.max)*fraction)));
      slider.dispatchEvent(new Event("input",{bubbles:true}));
    };
    seek(0.5);
    await waitFor(() => find(".replay-clock b").textContent !== "0:00", "Replay seek did not move the clock");
    const atHalf = Number(canvas.dataset.units);
    const sampleSecond = Math.min(392, Math.floor(Number(slider.max) / 22.4));
    seek(sampleSecond * 22.4 / Number(slider.max));
    await waitFor(() => find(".replay-clock b").textContent === Math.floor(sampleSecond / 60) + ":" + String(sampleSecond % 60).padStart(2, "0"), "Position did not match the game clock");
    const analysis = window.sc2Assistant.analysis;
    const data = await analysis.data((await analysis.status()).id);
    if (data.story.events.some(e => ["SCV", "Probe", "Drone"].includes(e.unit))) {
      await waitFor(() => Number(canvas.dataset.portraits) > 0, "Replay portraits did not decode");
    }
    const tracking = await checkPositions(analysis, data, canvas, slider);
    const copies = data.story.events.filter(e => e.kind === "spawn" && e.hallucination);
    const copy = copies[0];
    if (copy) {
      const tags = new Set(copies.map(e => e.tag));
      if (data.events.some(e => tags.has(e.tag))) throw Error("Hallucination counted as a real loss");
      const prior = slider.value;
      seek(copy.tick / Number(slider.max));
      await waitFor(() => Number(slider.value) === copy.tick && Number(canvas.dataset.hallucinations) > 0, "No visible hallucination on spawn");
      const real = new Set();
      for (const e of data.story.events) {
        if (e.tick > copy.tick) break;
        if (e.team === copy.team && e.unit === copy.unit && !e.hallucination && e.category === "army"
            && e.kind !== "death" && e.kind !== "retire") real.add(e.tag);
        else real.delete(e.tag);
      }
      const team = document.querySelectorAll(".team-score")[copy.team];
      const icon = [...team.querySelectorAll(".army-icons span")].find(el => el.dataset.unit === copy.unit);
      if (icon && Number(icon.querySelector("b").textContent) !== real.size) throw Error("Hallucination in army icons");
      await resize(760,520);
      checkLayout("hallucination");
      await resize(1469,860);
      seek(Number(prior) / Number(slider.max));
      await waitFor(() => slider.value === prior, "Did not return from hallucination check");
    }
    const fogTime = slider.value;
    const fog = find(".fog-toggle");
    if (!fog || fog.getAttribute("aria-pressed") !== "false") throw Error("Default map should show both teams");
    fog.click();
    const hasSwitch = data.teams.length === 2;
    const perspective = () => find(hasSwitch ? ".fog-switch input:checked" : ".fog-player select")?.value;
    await waitFor(() => find(".map-surface").dataset.fog === "on" && perspective() === "all" &&
      canvas.dataset.visibleUnits === canvas.dataset.units, "Fog must start with all players");
    const visible = [];
    if (hasSwitch) {
      const stops = [...document.querySelectorAll(".fog-switch input")];
      if (stops.map(s => s.value).join(",") !== "0,all,1" || find(".fog-player select"))
        throw Error("Expected three fog switch positions in scoreboard order");
    } else if (find(".fog-player select").options.length !== data.teams.length + 1) {
      throw Error("Missing team vision options");
    }
    const switchTo = async side => {
      const rect = find(".fog-switch")?.getBoundingClientRect();
      if (hasSwitch) {
        const input = find('.fog-switch input[value="' + side + '"]');
        const hit = input.getBoundingClientRect();
        if (document.elementFromPoint(hit.x + hit.width/2, hit.y + hit.height/2) !== input)
          throw Error("Fog switch hit area is obscured");
        input.click();
      } else {
        const select = find(".fog-player select");
        select.value = String(side);
        select.dispatchEvent(new Event("change",{bubbles:true}));
      }
      await waitFor(() => perspective() === String(side) &&
        (side !== "all" || canvas.dataset.visibleUnits === canvas.dataset.units), "Cannot switch vision");
      await pause(40);
      if (rect) {
        const current = find(".fog-switch").getBoundingClientRect();
        if (Math.abs(rect.x-current.x) > 1 || Math.abs(rect.width-current.width) > 1)
          throw Error("Changing the fog caption moved the switch");
        if (side !== "all" && !find(".fog-caption").textContent.startsWith(
          document.querySelectorAll(".team-score .team-identity strong")[side].textContent))
          throw Error("Fog side differs from the scoreboard");
      }
      if (slider.value !== fogTime || Number(canvas.dataset.visibleUnits) > Number(canvas.dataset.units)
          || find(".map-surface").dataset.fog !== "on") throw Error("Invalid vision or unexpected camera time");
    };
    for (let side = 0; side < data.teams.length; side++) {
      await switchTo(side);
      visible.push(Number(canvas.dataset.visibleUnits));
      await switchTo("all");
    }
    const fitChecks = [];
    const checkMapFit = async () => {
      // WebView can report the new CSS size before ResizeObserver has resized
      // the canvas and projected the terrain. Compare the same layout frame.
      const ratio = Math.min(devicePixelRatio, 3);
      const sizes = () => [canvas.clientWidth, canvas.clientHeight,
        Math.round(canvas.width / ratio), Math.round(canvas.height / ratio)];
      const before = sizes();
      await waitFor(() => Math.abs(canvas.width / ratio - canvas.clientWidth) <= 1 &&
        Math.abs(canvas.height / ratio - canvas.clientHeight) <= 1, "Map resize pending during fog check");
      fitChecks.push({ before, after: sizes() });
      const area = find(".map-surface").getBoundingClientRect();
      const image = find(".map-surface img")?.getBoundingClientRect();
      for (const selector of [".map-view-controls", ".map-tools"]) {
        const rect = find(selector).getBoundingClientRect();
        if (rect.left < area.left || rect.top < area.top || rect.right > area.right || rect.bottom > area.bottom)
          throw Error("Clipped map controls: " + selector);
        if (image && rect.bottom > image.top + 1 && rect.right > image.left + 1 && rect.left < image.right - 1)
          throw Error("Controls obscure the full map: " + selector + " " +
            JSON.stringify({ viewport: [innerWidth, innerHeight], before, after: sizes(),
              tools: find(".map-surface").dataset.tools, area, image, rect }));
      }
    };
    await checkMapFit();
    const fogSize = [innerWidth, innerHeight];
    await resize(760,520);
    await switchTo(0);
    checkLayout("fog-compact");
    await checkMapFit();
    await resize(...fogSize);
    fog.click();
    await waitFor(() => find(".map-surface").dataset.fog === "off" && perspective() === undefined, "Fog did not switch off");
    fog.click();
    await waitFor(() => perspective() === "all" && canvas.dataset.visibleUnits === canvas.dataset.units, "Re-enabling fog did not restore shared vision");
    await checkMapFit();
    fog.click();
    await waitFor(() => find(".map-surface").dataset.fog==="off" && canvas.dataset.visibleUnits === canvas.dataset.units, "Cannot restore both teams");
    if (slider.value !== fogTime) throw Error("Fog moved the playhead");
    function checkLosses() {
      const t = Number(slider.value);
      const count = data.events.filter(e => e.tick <= t).length;
      if (find(".match-loss-count").textContent !== count + "/" + data.events.length) throw Error("Incorrect match losses at " + t);
      for (const indicator of document.querySelectorAll(".building-count .under-construction")) {
        if (!indicator.querySelector("svg") || !/^\+\d+$/.test(indicator.textContent.trim()))
          throw Error("Construction indicator should contain only the hammer and count");
      }
      const scores = [...document.querySelectorAll(".team-score .team-resource-loss")];
      if (scores.length !== data.teams.length) throw Error("Missing team resource losses");
      const totals = scores.map((node, team) => {
        const sample = data.resource_timeline.findLast(s => s.team === team && s.tick <= t);
        const minerals = sample?.minerals, gas = sample?.gas;
        const total = minerals != null && gas != null ? minerals + gas : null;
        for (const [k, n] of Object.entries({minerals,gas,total})) {
          if (node.dataset[k] !== (n == null ? undefined : String(n))) throw Error("Incorrect loss " + k + " at " + t);
        }
        return {minerals,gas,total};
      });
      const sum = totals.every(s => s.total != null) ? String(totals.reduce((n,s) => n+s.total,0)) : "—";
      if (find(".total-loss b").textContent.replace(/[Σ\s]/g,"") !== sum) throw Error("Incorrect combined losses");
      return totals;
    }
    const lossesAtSample = checkLosses();
    const scoreboard = [...document.querySelectorAll(".team-score")].map(node => ({
      army: node.querySelector(".army-supply b").textContent,
      buildings: node.querySelector(".building-count b").textContent,
      economy: [...node.querySelectorAll(".team-economy > span")].map(el => el.textContent)
    }));
    if (scoreboard.length < 1) throw Error("Missing team comparison");
    const lateSecond = Math.min(992, Math.floor(Number(slider.max) / 22.4));
    seek(lateSecond * 22.4 / Number(slider.max));
    await waitFor(() => find(".replay-clock b").textContent === Math.floor(lateSecond / 60) + ":" + String(lateSecond % 60).padStart(2, "0"), "Seeking late in the match failed");
    const lossesLate = checkLosses();
    checkLayout("late-game");
    seek(1);
    await waitFor(() => Number(slider.value) === Number(slider.max), "Cannot reach last game tick");
    await pause(80);
    const lossesEnd = checkLosses();
    const strips = [...document.querySelectorAll(".team-upgrades")];
    if (strips.length !== data.teams.length) throw Error("Missing upgrade bar");
    const complete = strips.map(bar => Number(bar.dataset.completed));
    const firstTech = data.story.events.find(e => e.kind === "upgrade" && e.tick > 0 &&
      /^(Stimpack|WarpGateResearch|zerglingmovementspeed|ShieldWall|GlialReconstitution|.+Level[1-3])$/i.test(e.upgrade));
    if (firstTech) {
      const team = data.players.find(p => p.pid === firstTech.owner_pid).team;
      const bar = strips[team];
      const history = bar.querySelector(".upgrade-history");
      bar.querySelector(".upgrade-trigger").click();
      await waitFor(() => history.matches(":popover-open"), "Upgrade details did not open");
      const choose = history.querySelector('[data-at="'+firstTech.tick+'"]');
      if (!choose || !complete[team] || history.querySelectorAll("button").length !== complete[team])
        throw Error("Completed upgrade missing or assigned to the wrong side");
      if (!choose.querySelector(".unit-icon") || !bar.querySelector(".upgrade-chip .unit-icon"))
        throw Error("Missing completed research icon");
      const bounds = history.getBoundingClientRect();
      if (bounds.right > innerWidth || bounds.bottom > innerHeight || bounds.width < 120) throw Error("Clipped upgrade history");
      choose.click();
      const chip = () => bar.querySelector('[data-tech="'+firstTech.upgrade+'"][data-owner="'+firstTech.owner_pid+'"]');
      await waitFor(() => chip() && Number(slider.value)===firstTech.tick && !history.matches(":popover-open"),
        "Upgrade did not jump to the exact completion");
      seek((firstTech.tick-1)/Number(slider.max));
      await waitFor(() => !chip(), "Upgrade displayed before it was ready");
      seek(0);
      await waitFor(() => strips.every(b => b.dataset.completed==="0"), "Research survived rewind to game start");
      seek(1);
      await waitFor(() => strips.every((b,i) => Number(b.dataset.completed)===complete[i]), "Research lost after seek");
    }
    seek(sampleSecond * 22.4 / Number(slider.max));
    await pause(80);
    checkLosses();
    if (find(".map-surface").dataset.view !== "top" || find(".map-view-controls button:not(.fog-toggle)"))
      throw Error("Expected only the fog control in top-down view");
    const marks = [...document.querySelectorAll(".battle-mark")];
    if (marks.length !== document.querySelectorAll(".battle-item").length) throw Error("Battle list and timeline disagree");
    let maxZones = 0;
    for (const [i, fight] of data.battles.entries()) {
      if (fight.x == null || fight.y == null) continue;
      const concurrent = data.battles.filter(b => b.x != null && b.y != null && b.start <= fight.start && b.end >= fight.start);
      if (concurrent.length < 2 || concurrent.length <= maxZones) continue;
      marks[i].click();
      await waitFor(() => marks[i].getAttribute("aria-pressed") === "true" &&
        concurrent.every(b => canvas.dataset.zones.split(",").includes(String(b.id))), "Missing concurrent battle zone");
      const active = marks.filter(mark => mark.dataset.active === "true");
      if (new Set(active.map(node => getComputedStyle(node).outlineColor)).size !== active.length ||
          document.querySelectorAll('.battle-item[data-active="true"]').length !== active.length)
        throw Error("Overlapping zones must use distinct colors on the timeline and list");
      maxZones = concurrent.length;
    }
    const major = marks.filter(mark => mark.dataset.major === "true");
    find(".battle-filter button:nth-child(2)").click();
    await waitFor(() => find(".battle-filter button:nth-child(2)").getAttribute("aria-pressed") === "true" &&
      document.querySelectorAll(".battle-item").length === major.length, "Major battle filter missed a fight");
    if (major.length) {
      find(".battle-item").click();
      await waitFor(() => major[0].getAttribute("aria-pressed") === "true" && find(".battle-breakdown .loss-types"),
        "Selecting a major fight did not show unit loss details");
      const selected = find('.battle-item[aria-pressed="true"]');
      const sums = [...selected.querySelectorAll(".battle-side .fight-cost")];
      if (!sums.length || sums.reduce((sum,node)=>sum + Number(node.dataset.total),0) !==
          Number(selected.querySelector(".battle-cost .fight-cost").dataset.total))
        throw Error("Battle cost must equal the sum of the sides' costs");
      const counts = [...selected.querySelectorAll("[data-loss-kind] b")];
      if (counts.reduce((sum,node)=>sum + Number(node.textContent),0) !== data.battles[marks.indexOf(major[0])].losses.length)
        throw Error("Battle unit and structure counts do not account for all losses");
      checkLayout("loss-details");
    }
    const skirmish = marks.find(mark => mark.dataset.major === "false");
    if (skirmish) skirmish.click();
    else find(".battle-filter button").click();
    await waitFor(() => find(".battle-filter button").getAttribute("aria-pressed") === "true" &&
      document.querySelectorAll(".battle-item").length === marks.length, "Could not return from major fights to all events");
    if (marks.length) {
      marks[0].click();
      await waitFor(() => find('.battle-item[aria-pressed="true"]') && marks[0].getAttribute("aria-pressed")==="true", "Battle selection failed");
      checkLayout("battle");
    }
    find('.replay-tabs [data-review="roster"]').click();
    await waitFor(() => find(".army-list"), "Roster not shown");
    const roster = find(".army-list");
    const production = find(".roster-production");
    if (roster.firstElementChild !== production || roster.querySelector(".team-resource-loss") ||
        roster.querySelectorAll(".player-queue").length !== data.players.length)
      throw Error("Production, player count or roster losses");
    for (const category of ["unit","building"]) {
      const group = roster.querySelector('.roster-section[data-category="'+category+'"]');
      if (group.querySelectorAll(".roster-player").length!==data.players.length ||
          [...group.querySelectorAll(".roster-tile")].some(n=>!n.title || !n.querySelector(".unit-icon") || !n.querySelector("b")))
        throw Error("Missing player, icon or quantity in the compact roster");
    }
    function checkArmy() {
      const t = Number(slider.value);
      if (find(".roster-footer .army-supply") || document.querySelectorAll(".roster-player .structure-value").length !== data.players.length)
        throw Error("Roster should compare costs and resources");
      for (const player of data.players) {
        const get = kind => find('.roster-footer [data-economy="'+kind+'"] [data-player="'+player.pid+'"]');
        const stats = data.economy.findLast(row => row.pid===player.pid && row.tick<=t);
        const counts = [...document.querySelectorAll('.roster-footer [data-casualties] [data-player="'+player.pid+'"]')];
        if (counts.length !== 2 || counts.reduce((sum,n)=>sum+Number(n.dataset.count),0) !==
            data.events.filter(e => e.owner_pid === player.pid && e.tick <= t).length)
          throw Error("Individual casualties do not match the playhead");
        for (const [key,m,g] of [["bank","minerals","gas"],["lost","lost_minerals","lost_gas"]]) {
          if (!get(key) || (stats?.[m] != null && stats?.[g] != null &&
              Number(get(key).dataset.total) !== stats[m]+stats[g])) throw Error("Wrong individual "+key);
        }
        if (!get("collected")) throw Error("Missing collection estimate");
      }
      for (const [team, score] of [...document.querySelectorAll(".team-score")].entries()) {
        const totals = {minerals:0,gas:0,total:0};
        let army = 0;
        for (const [i, player] of data.players.entries()) {
          if (player.team !== team) continue;
          army += Number(find('.roster-player[data-player="'+player.pid+'"][data-supply]').dataset.supply);
          const value = find('.roster-player[data-player="'+player.pid+'"] .army-value');
          for (const k of Object.keys(totals)) totals[k] += Number(value.dataset[k]);
        }
        const value = score.querySelector(".army-value");
        const race = data.players.find(p=>p.team===team).race;
        if (!score.querySelector(".workforce .workers .unit-icon") || !score.querySelector(".workforce .army-supply .unit-icon") ||
            score.querySelector(".army-supply").dataset.unit !== (race==="Zerg"?"Zergling":race==="Protoss"?"Zealot":"Marine"))
          throw Error("Army supply and workers need race portraits");
        if (army !== Number(score.querySelector(".army-supply b").textContent.replace(",",".")) ||
            totals.total !== totals.minerals + totals.gas ||
            Object.keys(totals).some(k => Number(value.dataset[k]) !== totals[k]))
          throw Error("Army supply or investment disagrees with the roster");
        for (const icon of score.querySelectorAll(".army-icons [data-unit]")) {
          if (/^Overlord|^Overseer|Larva|Cocoon$|Egg$/.test(icon.dataset.unit)) throw Error("Non-army portrait in army summary");
        }
      }
      for (const item of document.querySelectorAll('.order-kind[data-kind="upgrade"] .order-row')) {
        if (!item.title || !item.querySelector(".unit-icon") || item.querySelector(".order-line"))
          throw Error("Upgrade order needs a compact tile and tooltip");
      }
    }
    checkArmy();
    const unitTable = find('.roster-section[data-category="unit"] button');
    const buildingTable = find('.roster-section[data-category="building"] button');
    const tableVisible = b => b && b.getAttribute("aria-expanded") === "true" && !document.getElementById(b.getAttribute("aria-controls")).hidden;
    if (!tableVisible(unitTable) || !tableVisible(buildingTable)) throw Error("Missing ready units or structures");
    unitTable.click();
    await waitFor(() => !tableVisible(unitTable) && tableVisible(buildingTable), "Could not collapse only units");
    if (tracking?.tracks && production.dataset.source !== "sc2") throw Error("Missing SC2 orders from refined positions");
    const interval = data.story.production?.find(o => o.start>0 && o.end-o.start>40 && !o.queued);
    if (interval && production.dataset.source==="tracker") {
      const row = () => production.querySelector('[data-player="'+interval.pid+'"] [data-order="'+interval.name+'"]');
      const at = Math.floor((interval.start+interval.end)/2);
      seek(at / Number(slider.max));
      await waitFor(() => row() && Number(slider.value)===at, "Production does not follow playhead");
      checkLayout("production");
      seek(0);
      await waitFor(() => !row() && Number(slider.value)===0,"Order remained visible after backward seek");
      seek(at / Number(slider.max));
      await waitFor(() => row(), "Order failed to reappear");
    }
    find('.replay-tabs [data-review="battles"]').click();
    await waitFor(()=>!find(".army-list"),"Roster remained visible");
    find('.replay-tabs [data-review="roster"]').click();
    await waitFor(()=>find(".army-list"),"Could not reopen Roster");
    const unitsAgain=find('.roster-section[data-category="unit"] button');
    const structuresAgain=find('.roster-section[data-category="building"] button');
    if (tableVisible(unitsAgain) || !tableVisible(structuresAgain)) throw Error("Roster collapse state was reset");
    structuresAgain.click();
    unitsAgain.click();
    await waitFor(()=>tableVisible(unitsAgain) && !tableVisible(structuresAgain), "Tables are not independent");
    structuresAgain.click();
    await waitFor(()=>tableVisible(structuresAgain),"Could not expand structures");
    for (const [w,h] of [[760,520],[1469,860]]) {
      await resize(w,h);
      await waitFor(() => {
        const dpr = Math.min(devicePixelRatio, 3);
        return Math.abs(canvas.width / dpr - canvas.clientWidth) <= 1 &&
          Math.abs(canvas.height / dpr - canvas.clientHeight) <= 1;
      }, "Map did not finish resizing with roster open");
      checkLayout("roster");
      if ([...document.querySelectorAll(".army-list,.player-queue,.order-row,.roster-counts")].some(n=>n.scrollWidth>n.clientWidth+2))
        throw Error("Roster overflows at "+w);
    }
    checkLosses();
    checkArmy();
    find(".map-tools button").click();
    await waitFor(() => !find(".map-tools button:nth-child(2)").disabled, "Zoom did not change");
    find(".map-tools button:last-child").click();
    await waitFor(() => find(".map-tools button:nth-child(2)").disabled, "Fit map did not reset");
    find(".layer-switches button").click();
    await waitFor(() => find(".layer-switches button").getAttribute("aria-pressed")==="false", "Layer did not toggle");
    seek(0);
    await waitFor(() => find(".replay-clock b").textContent === "0:00", "Could not return to replay start");
    find(".speed-switch button:nth-child(2)").click();
    find(".play-replay").click();
    await waitFor(() => find(".play-replay").getAttribute("aria-pressed")==="true", "Play did not start");
    if (!document.hidden) await waitFor(() => Number(slider.value) > 0, "Replay clock stalled");
    find(".play-replay").click();
    find('.replay-tabs [data-review="coach"]').click();
    await waitFor(() => find(".coach-link") && find(".coach-panel small"), "Coach status missing");
    checkLayout("replay-coach");
    if (find(".request-coach")) throw Error("No saved key, but request action enabled");
    const requestedLanguage = (await window.sc2Assistant.analysis.keyStatus()).language;
    const requestedLabel = { de:"Deutsch", en:"English", ru:"Русский" }[requestedLanguage];
    if (find("#review-model").value !== "gpt-6.1-terra" || !requestedLabel || !find(".coach-meta").textContent.includes(requestedLabel)) {
      throw Error("Saved model/language not applied to review");
    }
    const model = find("#review-model");
    model.value = "gpt-6.3-astra";
    model.dispatchEvent(new Event("change", { bubbles:true }));
    await pause(80);
    if (model.value !== "gpt-6.3-astra" || (await analysis.keyStatus()).model !== "gpt-6.1-terra") throw Error("One-time model changed the preference");
    if (data.players.some(p => p.opening_mechanics)) {
      find(".opening-mmr summary").click();
      await waitFor(() => find(".opening-mmr[open] .execution-observed"), "Offline opening scores are missing");
      const scores = document.querySelectorAll(".opening-mmr .execution-observed td");
      data.players.forEach((p, index) => {
        const score = p.opening_mechanics?.estimate;
        if (scores[index]?.textContent !== (score ? "≈ " + score : "—")) throw Error("Opening score belongs to the wrong player");
      });
      const toggle = find(".opening-mmr .compare-rating");
      if (toggle) {
        if (toggle.getAttribute("aria-pressed") !== "false") throw Error("Replay MMR revealed automatically");
        toggle.click();
        await waitFor(() => toggle.getAttribute("aria-pressed") === "true", "No local MMR comparison");
        toggle.click();
      }
      find(".opening-mmr summary").click();
    }
    find(".coach-preview summary").click();
    await waitFor(() => find(".match-evidence .evidence-raw pre"), "Local preview missing without a key", 30000);
    const input = JSON.parse(find(".evidence-raw pre").textContent);
    if (!input.comparison?.at?.length || input.player_count !== data.players.length ||
        /"(tag|x|y|pid|owner_pid|owner_name|map|path|replay_mmr|opening_mechanics|spaced_commands|human|region)"\s*:/.test(JSON.stringify(input)))
      throw Error("Unexpected preview data");
    if (input.performance?.players) {
      const signals = input.performance.players;
      const selectedPid = Number(find(".coach-panel label select").value);
      const seat = data.players.find(p => p.pid === selectedPid);
      if (!seat || signals.you?.apm !== (seat.apm ?? null) || Object.keys(signals).length !== data.players.length)
        throw Error("Player evidence does not match the selected player or the number of participants");
      find(".evidence-level summary").click();
      await waitFor(() => document.querySelectorAll(".evidence-level[open] > div:not(.level-trades) dl").length === data.players.length, "Level signals missing");
      if (input.performance.trade_windows?.length &&
          document.querySelectorAll(".level-trades dd").length !== input.performance.trade_windows.length)
        throw Error("Per-fight resource losses are missing from the preview");
      if (find(".evidence-level dd").textContent !== String(seat.apm ?? "—")) throw Error("APM not shown for selected player");
    } else if (!input.performance?.unavailable) throw Error("Missing level status");
    const arrivalLists = [input.your_timing, input.opponent_timing]
      .map(side => side?.early_field_arrivals).filter(list => list?.length);
    if (arrivalLists.length && data.teams.length > 1) {
      const opening = find(".evidence-opening");
      if (!opening) throw Error("Missing opening with army arrivals");
      if (!opening.open) opening.querySelector("summary").click();
      const sections = opening.querySelectorAll(".build-arrivals");
      if (sections.length !== arrivalLists.length) throw Error("Missing player arrival list");
      for (const [index, arrivals] of arrivalLists.entries()) {
        const section = sections[index];
        if (!section.open) section.querySelector("summary").click();
        const links = [...section.querySelectorAll(".coach-time")];
        if (links.length !== arrivals.length || links.some((link, i) => link.textContent !== arrivals[i][0]))
          throw Error("Incorrect army arrival times in list " + (index + 1));
        links[0].click();
        await waitFor(() => find(".replay-clock b").textContent === arrivals[0][0], "Arrival time did not seek");
      }
      checkLayout("coach-arrivals");
    }
    if (tracking?.frames && data.teams.length === 2 && !input.position_summary?.scouting)
      throw Error("Positions missing from the coach preview");
    if (data.players.length === 2 && data.teams.length === 2) {
      const opening = find(".evidence-opening");
      if (input.comparison.opening_exchange && !opening) throw Error("Missing opening exchange");
      if (opening) {
        if (!opening.open) opening.querySelector("summary").click();
        const build = opening.querySelector("li .coach-time");
        if (build) {
          build.click();
          await waitFor(() => find(".replay-clock b").textContent === build.textContent, "Opening time did not seek");
        }
      }
      const first = find(".match-evidence > .evidence-table .coach-time");
      if (!first) throw Error("No timed comparison");
      first.click();
      await waitFor(() => find(".replay-clock b").textContent === first.textContent &&
        find(".play-replay").getAttribute("aria-pressed") === "false", "Preview seek failed");
    }
    const deficit = input.comparison.sustained_deficit;
    if (deficit) {
      const time = find(".evidence-alert button");
      if (time?.textContent !== deficit.from || !find(".evidence-values[open] [data-deficit=true]"))
        throw Error("Matched deficit is not visible in preview");
      time.click();
      await waitFor(() => find(".replay-clock b").textContent === deficit.from, "Deficit time did not seek");
    }
    const beforePreview = [innerWidth, innerHeight];
    find(".evidence-raw summary").click();
    for (const summary of document.querySelectorAll(".evidence-scout summary")) summary.click();
    await resize(760,520);
    checkLayout("coach-input-compact");
    await resize(...beforePreview);
    checkLayout("coach-input");
    find(".coach-preview summary").click();
    if ((await analysis.cache()).coach.count) throw Error("Preview created a paid run");
    const history = await analysis.coachHistory(data.id, data.players[0].pid, requestedLanguage);
    if (history.length || document.querySelector(".coach-run")) throw Error("Unexpected paid request");
    const at = slider.value;
    find(".coach-link").click();
    await waitFor(() => find("#coach-key")?.clientHeight > 0, "Coach link did not open settings");
    if (tracking?.cached) {
      // Only a test profile on its second pass. Keep the original .SC2Replay,
      // selected match and coaching preferences. No user cache is accessed.
      find('[role=tab][id$="-tab-analysis"]').click();
      await waitFor(() => find('[data-cache="positions"] button')?.disabled === false, "Saved positions absent from settings");
      if ((await analysis.cache()).positions.count !== 1) throw Error("Cache count mismatch");
      find('[data-cache="positions"] button').click();
      await waitFor(() => find('.cache-confirm'), "Cache deletion lacks confirmation");
      find('.cache-confirm button').click();
      if ((await analysis.cache()).positions.count !== 1) throw Error("Dismissed deletion still purged data");
      await waitFor(() => !find('.cache-confirm'), "Cannot dismiss removal");
      find('[data-cache="positions"] button').click();
      await waitFor(() => find('.cache-confirm .cache-delete'), "Cannot confirm removal");
      find('.cache-confirm .cache-delete').click();
      await waitFor(async () => !find('.cache-confirm') && !(await analysis.cache()).positions.count && canvas.dataset.tracking === "tracker", "Cache persisted in memory or on disk");
      if ((await analysis.status()).id!==data.id || (await analysis.keyStatus()).model!=="gpt-6.1-terra")
        throw Error("Cache clear changed replay selection or preferences");
    }
    await navigate("analysis", ".analysis-view:not([hidden])");
    if (slider.value !== at || !slider.isConnected) throw Error("Replay position lost while changing settings");
    if (overflow.size) throw Error("Horizontal overflow: " + [...overflow].join(", "));
    return {checked:true,tracking,complete,hallucinations:copies.length,preview:{opening: input.comparison.opening_exchange?.battle, deficit: deficit?.from,times:input.comparison.at.length,refined:!!input.position_summary},fog:{visible,fitChecks},maxZones,marks:marks.length,major:major.length,sampleSecond,scoreboard,lossesAtSample,lateSecond,lossesLate,lossesEnd,portraits:Number(canvas.dataset.portraits),patch:data.patch,atHalf,terrain:find(".map-surface").dataset.terrain};
  }
  try {
    const bridge = window.sc2Assistant;
    if (!bridge) throw Error("Bridge unavailable");
    if ((await bridge.updates.check(false)).status !== "offline" || (await bridge.updates.check(true)).status !== "offline")
      throw Error("Updates must be disabled in an isolated profile");
    if (await bridge.feedback.status() !== "offline") throw Error("Feedback must be disabled offline");
    let feedbackBlocked = false;
    try { await bridge.feedback.send({}); } catch (e) { feedbackBlocked = String(e).includes("feedback_offline"); }
    if (!feedbackBlocked) throw Error("Feedback request was not blocked offline");
    let refused = false;
    try { await bridge.strategy.suggest({ opponentId: "o1", race: "Terran", matchId: "m1" }, "de", "gpt-5.4-mini"); }
    catch (e) { refused = String(e).includes("coach_offline"); }
    if (!refused) throw Error("AI tag request was not blocked offline");
    const initial = await bridge.listOpponents();
    const persistedNote = initial.opponents[0]?.raceProfiles?.Terran?.notes?.includes("native smoke note") ?? false;
    const savedTags = initial.opponents[0]?.raceProfiles?.Protoss?.strategyTags ?? [];
    const edit = expected => ({opponentId: "o1", race: "Protoss", expected});
    const withTag = (await bridge.strategy.edit({...edit(savedTags), suggestions:["proxyGate"]})).opponent;
    const tagged = withTag.raceProfiles.Protoss.strategyTags;
    if (tagged.length !== savedTags.length + 1 || tagged.at(-1) !== "@proxyGate" || withTag.race !== initial.opponents[0].race)
      throw Error("Race-scoped tags not appended independently");
    let stale = false;
    try { await bridge.strategy.edit({...edit(savedTags), suggestions:["workers"]}); }
    catch (e) { stale = String(e).includes("tags_changed"); }
    if (!stale) throw Error("Stale tags overwrote a newer edit");
    await bridge.strategy.edit({...edit(tagged), remove:tagged.length-1});
    const opponents = await bridge.addOpponentNote({ opponentId: "o1", note: "native smoke note", race: "Terran" });
    if (!opponents.opponent.raceProfiles?.Terran?.notes?.includes("native smoke note")) throw Error("Race-scoped note was not saved");
    const favorite = await bridge.toggleMatchFavorite({ matchId: "m1" });
    const details = await bridge.getMatchDetails({ matchId: "m1" });
    if (details.details?.mapName !== 'Map, "A" & B' || !details.details.parseError) throw Error("Match detail/error contract changed");
    const before = await native("smokeWindowState");
    if (before.checkVoices && persistedNote) await changeInterfaceLanguage("de", "ru");
    await bridge.setCompactWindow({ compact: true, width: 400, height: 220, offsetX: 10, offsetY: 10 });
    const compact = await native("smokeWindowState");
    await bridge.setCompactWindow({ compact: false });
    const restored = await native("smokeWindowState");
    if (Math.abs(compact.width - 400) > 2 || Math.abs(compact.height - 220) > 2) throw Error("Native compact size was constrained");
    if (Math.abs(restored.width - before.width) > 2 || Math.abs(restored.height - before.height) > 2) throw Error("Native window size did not restore");
    await bridge.saveSettings({ overlayCustomPosition: { x: -5.5, y: 100.5 } });
    const settings = await bridge.getSettings();
    if (settings.settings.overlayCustomPosition?.x !== -5 || settings.settings.overlayCustomPosition?.y !== 101) throw Error("Coordinate normalization changed");
    const voiceModule = await import("http://voice-model.localhost/wasm/ort-wasm-simd-threaded.mjs");
    if (!voiceModule) throw Error("Local voice module did not load");
    let rejectedExternal = false;
    try { await native("openExternalUrl", { url: "file:///C:/Windows" }); } catch { rejectedExternal = true; }
    if (!rejectedExternal) throw Error("External URL validation failed");
    if (!before.resizable) throw Error("Main window is fixed");
    await waitForViewport();
    const responsiveSizes = await checkResponsiveViews();
    await checkLibrary(persistedNote);
    await checkSettingsTabs(persistedNote, before.checkVoices);
    await navigate("info", ".info-replays");
    if (!find(".info-replays").textContent.includes("OpenAI") || !find(".info-replays").textContent.includes("Уточнить позиции")) throw Error("Analysis guidance incomplete");
    checkLayout("analysis-info");
    const finalSettings = await bridge.getSettings();
    if (finalSettings.settings.language !== settings.settings.language) throw Error("Tab switching persisted unapplied changes");
    let postmatch = await native("getPostmatchStatus");
    const postmatchPreparation = await native("smokePreparePostmatch");
    let postmatchCounts = null;
    let mapBackground = null;
    let playback = null;
    if (postmatchPreparation.requested) {
      const deadline = performance.now() + 50000;
      do {
        postmatch = await native("getPostmatchStatus");
        if (postmatch.status !== "processing") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (performance.now() < deadline);
      if (postmatch.status !== "ready") throw Error("Native postmatch preparation: " + JSON.stringify(postmatch));
      postmatchCounts = await native("smokePostmatchCounts");
      if (!postmatchCounts || postmatchCounts.players < 1 || postmatchCounts.teams < 1) throw Error("Native postmatch facts were omitted");
      if (JSON.stringify(postmatchCounts) !== JSON.stringify(postmatchPreparation.decoded)) throw Error("Native projection changed replay fact counts");
      mapBackground = await native("smokeMapBackground");
      playback = await checkPlayback(mapBackground);
    } else if (postmatch.status !== "empty") throw Error("Postmatch analysis was invented without a replay");
    let arbitraryPath = false;
    try { await native("prepareLatestAnalysis", { replayPath:"invalid.SC2Replay" }); } catch { arbitraryPath = true; }
    if (!arbitraryPath) throw Error("Latest analysis accepted caller path");
    let missingPostmatchRejected = false;
    try { await native("preparePostmatch", { matchId: "__not_saved__" }); } catch { missingPostmatchRejected = true; }
    if (!missingPostmatchRejected) throw Error("Unknown postmatch was accepted");
    if (before.checkVoices && !persistedNote) await changeInterfaceLanguage("ru", "de");
    const savedLanguage = (await bridge.getSettings()).settings.language;
    await bridge.closeWindow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await native("smokeReport", { ok: true, settings: finalSettings, opponents: await bridge.listOpponents(), matches: await bridge.listMatches(),
      monitoring: await bridge.getMonitoringStatus(), voices: await bridge.listAvailableVoices(), favorite, persistedNote,
      nativeWindow: { before, compact, restored }, savedLanguage, settingsTabsChecked: true, localVoiceModuleImported: true, invalidExternalRejected: true,
      responsiveSizes, missingLinkChecked, playback, feedbackChecked: true, coachKeyChecked: true, windowModesChecked: true, analysisChecked: true, missingPostmatchRejected,
      postmatch: { requested: postmatchPreparation.requested, initialStatus: postmatchPreparation.initialStatus, status: postmatch.status, counts: postmatchCounts, mapBackground } });
  } catch (error) {
    await native("smokeReport", { ok: false, error: String(error) });
  }
})();
