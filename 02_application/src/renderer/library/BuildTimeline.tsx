import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type Ref } from "react";
import type { BuildNote, BuildStep } from "../../shared/ipc/notebook.js";
import { clock } from "../analysis/replay.js";
import { CatalogIcon } from "../analysis/UnitIcon.js";
import { LibraryIcon } from "./LibraryIcon.js";
import { TimelineViewport } from "./TimelineViewport.js";
import { arrange, axisInset, baseDuration, buildKinds, itemKind, itemLabel, laneHeight, limitSeconds, limitSteps,
  maxAmount, palette, parseSeconds, readyAt, stepDuration, timelineLength, toPixel, toSecond, type BuildKind } from "./build-plan.js";

type Props = { build: BuildNote; locale: AppLanguage; onChange?: (steps: BuildStep[]) => void };
type Drag = { id: number; index?: number; item: string; x: number; y: number; moving: boolean };
type Ghost = { item: string; x: number; y: number; second?: number };
const kindLabels = { unit: ["Units", "Юниты", "Einheiten"], building: ["Structures", "Здания", "Gebäude"], upgrade: ["Upgrades", "Грейды", "Upgrades"] };
const zoomLevels = [60, 100, 150, 240, 360];

// Keep the ruler on the same pixel scale as the orders. An interval ends
// just before the next minute, so the final label has no ticks after it.
const BuildRuler = memo(function BuildRuler({ horizon, ppm }: { horizon: number; ppm: number }) {
  return <div className="build-ruler" aria-hidden="true">
    {Array.from({ length: horizon / 60 }, (_, minute) => (
      <div key={minute} className="ruler-minute" style={{ left: toPixel(minute * 60, ppm), width: ppm }}>
        <span className="ruler-time">{clock(minute * 60)}</span>
        {[15, 30, 45].map(seconds => (
          <span key={seconds} className="ruler-tick" data-seconds={seconds} style={{ left: seconds * ppm / 60 }}>
            <span>{seconds}</span>
          </span>
        ))}
      </div>
    ))}
    <span className="ruler-time" style={{ left: toPixel(horizon, ppm) }}>{clock(horizon)}</span>
  </div>;
});

function StepIcon({ item }: { item: string }) {
  return item === "action" ? <LibraryIcon name="action" /> : <CatalogIcon name={item} />;
}

function TimeField({ locale, value, change, ref }: {
  locale: AppLanguage; value: number; change: (second: number) => void; ref: Ref<HTMLInputElement>;
}) {
  const [text, setText] = useState(clock(value));
  useLayoutEffect(() => setText(clock(value)), [value]);
  function commit(raw: string) {
    // The last input and blur can be delivered before the next React render.
    const parsed = parseSeconds(raw);
    if (parsed !== undefined && parsed !== value) change(parsed);
    setText(clock(parsed ?? value));
  }
  return <label className="build-time-input" title={uiText(locale, "minutesAndSecondsOrTotalSeconds")}>
    <LibraryIcon name="clock" />
    <input ref={ref} type="text" value={text} placeholder="0:00" maxLength={6} aria-invalid={parseSeconds(text) === undefined}
      aria-label={uiText(locale, "stepTime")} onChange={event => setText(event.target.value)} onBlur={event => commit(event.currentTarget.value)}
      onFocus={event => event.target.select()} onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        if (event.key === "Escape") { event.preventDefault(); setText(clock(value)); }
      }} />
  </label>;
}

function DurationField({ step, locale, change }: { step: BuildStep; locale: AppLanguage; change: (duration?: number) => void }) {
  const value = stepDuration(step);
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value, step.item]);
  const standard = baseDuration(step.item);
  const title = locale === "de" ? "Standardzeit · " + standard + " s" : locale === "ru" ? "Обычное время · " + standard + " с" : "Standard time · " + standard + " s";
  return <label className="build-duration-edit" title={title}>
    <LibraryIcon name="clock" />
    <input type="number" min={1} max={limitSeconds} aria-label={uiText(locale, "durationInSeconds")}
      value={text} onChange={e => setText(e.target.value)}
      onFocus={event => event.target.select()} onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        if (event.key === "Escape") setText(String(value));
      }} onBlur={() => {
        const next = text === "" ? standard : Math.min(limitSeconds, Math.max(1, Math.round(Number(text))));
        if (next !== value) change(next === standard ? undefined : next);
        setText(String(next));
      }} />
    {uiText(locale, "secondsShort")}
  </label>;
}

export function BuildTimeline({ build, locale, onChange }: Props) {
  const [category, setCategory] = useState<BuildKind>("unit");
  const [search, setSearch] = useState("");
  // A full replay needs room for many short simultaneous orders.
  const [zoom, setZoom] = useState(() => build.steps.length >= 60 ? 3 : 1);
  const [until, setUntil] = useState(600);
  const [axisWidth, setAxisWidth] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [selected, setSelected] = useState<number>();
  const [ghost, setGhost] = useState<Ghost>();
  const [caption, setCaption] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const blockClick = useRef(false);
  const comment = useRef<HTMLInputElement>(null);
  const timeField = useRef<HTMLInputElement>(null);
  const { steps } = build;
  const ppm = zoomLevels[zoom];
  const layout = useMemo(() => arrange(steps, ppm), [steps, ppm]);
  const current = selected === undefined ? undefined : steps[selected];
  const second = current?.second ?? cursor;
  const horizon = timelineLength(axisWidth, ppm, until, Math.max(layout.last, second));
  const available = palette(build.race, category, search);
  const locked = steps.length >= limitSteps;
  const durationLabel = (seconds: number) => seconds + (uiText(locale, "secondsSuffix"));
  const estimatedHint = uiText(locale, "estimatedStartTime");
  const startLabel = (step: BuildStep) => (step.estimated ? "≈" : "") + clock(step.second);
  const title = (step: BuildStep) => [startLabel(step), stepDuration(step) ?
    "→ " + clock(readyAt(step)) + " (+" + durationLabel(stepDuration(step)) + ")" : "", itemLabel(step.item, locale),
    step.count > 1 ? "×" + step.count : "", step.estimated && estimatedHint, step.comment].filter(Boolean).join(" · ");

  useEffect(() => {
    const area = scroll.current;
    if (!area) return;
    const resize = new ResizeObserver(() => {
      if (area.clientWidth) setAxisWidth(area.clientWidth);
    });
    resize.observe(area);
    return () => resize.disconnect();
  }, []);

  function reveal(at: number, scale = ppm, lane?: number) {
    requestAnimationFrame(() => {
      const area = scroll.current;
      if (!area) return;
      const x = toPixel(at, scale);
      if (x < area.scrollLeft + 24 || x > area.scrollLeft + area.clientWidth - 24)
        area.scrollLeft = x - area.clientWidth * .4;
      if (lane !== undefined) {
        const y = 41 + lane * laneHeight;
        if (y < area.scrollTop + 29 || y + 49 > area.scrollTop + area.clientHeight) area.scrollTop = y - 34;
      }
    });
  }

  function rescale(next: number) {
    const area = scroll.current;
    setZoom(next);
    if (!area) return;
    const relative = toPixel(second, ppm) - area.scrollLeft;
    const visible = relative >= 24 && relative <= area.clientWidth - 24;
    const anchor = visible ? relative : area.clientWidth / 2;
    const at = visible ? second : (area.scrollLeft + anchor - axisInset) * 60 / ppm;
    const nextPpm = zoomLevels[next];
    const lane = visible && selected !== undefined ?
      arrange(steps, nextPpm).items.find(it => it.index === selected)?.lane : undefined;
    requestAnimationFrame(() => { area.scrollLeft = toPixel(at, nextPpm) - anchor; });
    if (lane !== undefined) reveal(second, nextPpm, lane);
  }

  function focus(index: number) {
    setSelected(index);
    setCursor(steps[index].second);
    reveal(steps[index].second, ppm, layout.items.find(it => it.index === index)?.lane);
  }

  function showStep(index: number) {
    focus(index);
    // Only scroll the note itself. The application title bar and menu are fixed.
    const axis = scroll.current;
    const panel = axis?.closest(".library-panel");
    if (!axis || !panel) return;
    const anchor = axis.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    const top = (panel.querySelector("header")?.clientHeight ?? 0) + 56;
    if (anchor < top || anchor + axis.clientHeight > panel.clientHeight)
      panel.scrollTop += anchor - top;
  }

  function update(index: number, patch: Partial<BuildStep>) {
    if (!onChange) return;
    const retimed = patch.second !== undefined || "duration" in patch;
    const updated = { ...steps[index], ...patch };
    if (retimed) delete updated.estimated;
    const next = steps.map((step, i) => i === index ? updated : step);
    onChange(next);
    if (retimed) {
      setSelected(index);
      setCursor(next[index].second);
      reveal(next[index].second, ppm, arrange(next, ppm).items.find(it => it.index === index)?.lane);
    }
  }

  function add(item: string, at: number) {
    if (!onChange || locked) return;
    const next = [...steps, { item, second: at, count: 1, comment: "" }];
    onChange(next);
    setSelected(steps.length);
    setCursor(at);
    reveal(at, ppm, arrange(next, ppm).items.find(it => it.index === steps.length)?.lane);
    if (item === "action") requestAnimationFrame(() => comment.current?.focus());
  }

  function timeAt(x: number, y: number) {
    const area = scroll.current;
    if (!area) return;
    const box = area.getBoundingClientRect();
    // The ruler starts inside the border. At the widest time range, even
    // a one-pixel shift advances the selected order by a whole second.
    const localX = x - box.left - area.clientLeft, localY = y - box.top - area.clientTop;
    if (localX < 0 || localY < 0 || localX > area.clientWidth || localY > area.clientHeight) return;
    return Math.min(horizon, toSecond(localX + area.scrollLeft, ppm));
  }

  // Pointer capture keeps palette → ruler dragging inside the WebView even
  // when the native host handles file drops. Only a drop inside commits.
  function begin(event: PointerEvent<HTMLButtonElement>, item: string, index?: number) {
    if (!onChange || event.button !== 0 || !event.isPrimary) return;
    blockClick.current = false;
    drag.current = { id: event.pointerId, item, index, x: event.clientX, y: event.clientY, moving: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    if (!d.moving && Math.hypot(d.x - event.clientX, d.y - event.clientY) < 5) return;
    d.moving = true;
    blockClick.current = true;
    setGhost({ item: d.item, x: event.clientX, y: event.clientY, second: timeAt(event.clientX, event.clientY) });
  }
  function stop() {
    drag.current = null;
    setGhost(undefined);
  }
  function drop(event: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    const at = timeAt(event.clientX, event.clientY);
    stop();
    if (!d.moving || at === undefined) return;
    if (d.index === undefined) add(d.item, at);
    else update(d.index, { second: at });
  }
  function dragging(item: string, index?: number) {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => begin(event, item, index),
      onPointerMove: move, onPointerUp: drop, onPointerCancel: stop, onLostPointerCapture: stop,
      onClick: (event: MouseEvent) => {
        event.stopPropagation();
        if (event.detail && blockClick.current) return;
        if (index === undefined) add(item, second);
        else focus(index);
      },
    };
  }
  useEffect(() => {
    if (!ghost) return;
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    window.addEventListener("keydown", cancel);
    window.addEventListener("blur", stop);
    const timer = window.setInterval(() => {
      const area = scroll.current;
      if (!area || ghost.second === undefined) return;
      const x = ghost.x - area.getBoundingClientRect().left;
      const dir = x < 36 ? -1 : x > area.clientWidth - 36 ? 1 : 0;
      if (!dir) return;
      const left = area.scrollLeft;
      area.scrollLeft += dir * 12;
      if (area.scrollLeft !== left) setGhost({ ...ghost, second: timeAt(ghost.x, ghost.y) });
    }, 40);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("keydown", cancel);
      window.removeEventListener("blur", stop);
    };
  }, [ghost, ppm, horizon]);

  return <section className="build-plan" data-edit={!!onChange}>
    {onChange && <div className="build-palette">
      <div className="build-tools">
        <div className="library-choice">
          {buildKinds.map(k => <button key={k} type="button" aria-pressed={category === k && !search.trim()}
            onClick={() => { setCategory(k); setSearch(""); setCaption(""); }}>{kindLabels[k][localeIndex(locale)]}</button>)}
        </div>
        <label className="library-search"><LibraryIcon name="search" />
          <input type="search" value={search} onChange={e => setSearch(e.target.value)}
            aria-label={uiText(locale, "searchAllIcons")} placeholder={uiText(locale, "searchIcons")} />
        </label>
        <button className="lib-button" type="button" disabled={locked} onClick={() => add("action", second)}>
          <LibraryIcon name="action" />{uiText(locale, "action")}</button>
      </div>
      <div className="palette-icons" onMouseLeave={() => setCaption("")}>
        {available.map(item => {
          const duration = baseDuration(item);
          const label = itemLabel(item, locale) + (duration ? " · " + durationLabel(duration) : "");
          return <button type="button" key={item} className="build-icon" data-item={item} data-kind={itemKind(item)} aria-label={label}
            title={label} disabled={locked} {...dragging(item)} onFocus={() => setCaption(label)}
            onBlur={() => setCaption("")} onMouseEnter={() => setCaption(label)}>
            <StepIcon item={item} />
            {/level[123]$/i.test(item) && <b>+{item.at(-1)}</b>}
          </button>;
        })}
        {!available.length && <span className="lib-muted">{uiText(locale, "nothingFound")}</span>}
      </div>
      <small>{locked ? (uiText(locale, "stepLimitReached")) + limitSteps :
        caption ? caption + " · " + clock(second) :
          uiText(locale, "dragAnIconOntoTheTimelineOrPick")}</small>
    </div>}
    <TimelineViewport axis={scroll} locale={locale} tools={<>
      <h3>{uiText(locale, "timeline")} · {steps.length}</h3>
      {!onChange && <div className="build-legend">
        {buildKinds.map(k => <span key={k} data-kind={k}>{kindLabels[k][localeIndex(locale)]}</span>)}
      </div>}
      {current && onChange && <button className="lib-button new-step" type="button" onClick={() => {
        setSelected(undefined);
        timeField.current?.focus();
      }}>{uiText(locale, "newStep")}</button>}
      {onChange && <TimeField ref={timeField} locale={locale} value={second} change={at => {
        if (selected !== undefined) update(selected, {second:at});
        else { setCursor(at); reveal(at); }
      }} />}
      {onChange && <button className="lib-button" type="button" disabled={horizon >= limitSeconds}
        onClick={() => {
          setUntil(Math.min(limitSeconds, horizon + 300));
          setSelected(undefined);
          setCursor(horizon);
          reveal(horizon);
        }}>+ 5:00</button>}
      <div className="build-zoom">
        {([-1, 1] as const).map(d => <button key={d} type="button" className="lib-button" disabled={!zoomLevels[zoom + d]}
          aria-label={d > 0 ? (uiText(locale, "zoomIn")) : (uiText(locale, "zoomOut"))}
          onClick={() => rescale(zoom + d)}>
          <LibraryIcon name={d > 0 ? "add" : "minus"} /></button>)}
      </div>
    </>}>
      <div className="build-track" style={{ width: toPixel(horizon, ppm) + axisInset, height: 45 + layout.lanes * laneHeight }}
        onClick={event => {
          const at = timeAt(event.clientX, event.clientY);
          if (at !== undefined) { setCursor(at); setSelected(undefined); }
        }}>
        <BuildRuler horizon={horizon} ppm={ppm} />
        <div className="build-grid" style={{ left: axisInset, right: axisInset, backgroundSize: ppm + "px 100%" }} />
        <i className="build-cursor" style={{ left: toPixel(ghost?.second ?? second, ppm) }} />
        {layout.items.map(({ step, x, lane, index, width, end }) => <button key={index} type="button" {...dragging(step.item, index)}
          aria-pressed={selected === index} aria-label={title(step)} title={title(step)} data-step={index}
          className="build-icon placed" style={{ left: x, top: 38 + lane * laneHeight }}
          data-at={step.second} data-end={end} data-item={step.item} data-kind={itemKind(step.item)}>
          {width > 0 && <span className="build-duration" aria-hidden="true" style={{width}}>
            {width >= 75 && <span>{clock(end)}</span>}
          </span>}
          <StepIcon item={step.item} />
          {step.count > 1 ? <b>{step.count}</b> : /level[123]$/i.test(step.item) && <b>+{step.item.at(-1)}</b>}
        </button>)}
        {!steps.length && <div className="build-drop-hint">{uiText(locale, "dropTheFirstIconHere")}</div>}
      </div>
    </TimelineViewport>
    {ghost && <div className="build-ghost" style={{ left: ghost.x, top: ghost.y }}>
      <StepIcon item={ghost.item} />{ghost.second === undefined ? itemLabel(ghost.item, locale) : clock(ghost.second)}
    </div>}
    {!onChange && current && <div className="build-detail build-preview">
      <strong><StepIcon item={current.item} />{itemLabel(current.item, locale)}{current.count > 1 && " ×" + current.count}</strong>
      <time title={current.estimated ? estimatedHint : undefined}>{startLabel(current)}{stepDuration(current) > 0 && " → " + clock(readyAt(current)) + " (+" + durationLabel(stepDuration(current)) + ")"}</time>
      {current.comment && <span>{current.comment}</span>}
    </div>}
    {selected !== undefined && current && onChange && <div className="build-detail">
      <strong><StepIcon item={current.item} />{itemLabel(current.item, locale)}</strong>
      {current.item !== "action" && <label>× <input type="number" min="1" max={maxAmount} aria-label={uiText(locale, "count")}
        value={current.count || ""} onChange={e => update(selected, { count: Math.min(maxAmount, Math.max(0, Math.floor(Number(e.target.value)))) })}
        onBlur={() => { if (!current.count) update(selected, { count: 1 }); }} /></label>}
      {stepDuration(current) > 0 && <>
        <DurationField key={selected} step={current} locale={locale} change={duration => update(selected, {duration})} />
        <button type="button" className="lib-button build-ready" disabled={readyAt(current)>limitSeconds}
          title={uiText(locale, "placeTheNextStepAtCompletion")}
          onClick={() => {
            const at = readyAt(current);
            setCursor(at);
            setSelected(undefined);
            reveal(at);
          }}>→ {clock(readyAt(current))}</button>
      </>}
      <input ref={comment} type="text" aria-label={uiText(locale, "stepNote")} value={current.comment} maxLength={240}
        placeholder={current.item === "action" ? (uiText(locale, "whatShouldHappenNow")) : (uiText(locale, "stepNote"))}
        onChange={e => update(selected, { comment: e.target.value })} />
      <button type="button" className="lib-button lib-danger" aria-label={uiText(locale, "removeStep")}
        onClick={() => { onChange(steps.filter((_, i) => i !== selected)); setSelected(undefined); }}>
        <LibraryIcon name="remove" />{uiText(locale, "remove")}</button>
    </div>}
    <div className="build-sequence">
      {layout.items.map(({ step, index }) => <button type="button" key={index} aria-pressed={selected === index}
        onClick={() => showStep(index)}>
        <time data-second={step.second} title={step.estimated ? estimatedHint : undefined}>{startLabel(step)}{stepDuration(step) > 0 && <small> → {clock(readyAt(step))}</small>}</time>
        <StepIcon item={step.item} />
        <strong>{itemLabel(step.item, locale)}{step.count > 1 && " ×" + step.count}</strong>
        <span>{step.comment || (step.item === "action" ? (uiText(locale, "describeTheAction")) : "")}</span>
      </button>)}
    </div>
  </section>;
}
