import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import {
  useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent,
  type ReactNode, type RefObject,
} from "react";
import { laneHeight } from "./build-plan.js";
import { LibraryIcon } from "./LibraryIcon.js";

type Size = number | "max" | undefined;
type Props = {
  locale: AppLanguage;
  axis: RefObject<HTMLDivElement | null>;
  tools: ReactNode;
  children: ReactNode;
};

const preference = "sc2-adjutant.buildTimeline.height";
const minimum = 112; // Ruler, at least one full lane and the horizontal scroll bar.
const clamp = (height: number, max: number) => Math.round(Math.max(minimum, Math.min(height, max)));

function initialSize(): Size {
  try {
    const saved = window.localStorage.getItem(preference);
    if (saved === "max") return saved;
    const value = Number(saved);
    if (Number.isSafeInteger(value) && value >= minimum) return value;
  } catch { /* Still resizable when WebView storage is unavailable. */ }
}

// Keep pointer updates inside the viewport. A dense imported build can have
// hundreds of icons and labels that do not need to be rebuilt during a drag.
export function TimelineViewport({ locale, axis, tools, children }: Props) {
  const id = useId();
  const bar = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; y: number; start: number } | null>(null);
  const [size, setSize] = useState<Size>(initialSize);
  const [preview, setPreview] = useState<number>();
  const [bounds, setBounds] = useState({ max: 310, normal: 310 });
  const { max, normal } = bounds;
  const height = clamp(preview ?? (size === "max" ? max : size ?? normal), max);
  const expanded = size === "max" || (height === max && height > normal);

  useLayoutEffect(() => {
    const area = axis.current, grip = handle.current, toolbar = bar.current;
    const panel = area?.closest<HTMLElement>(".library-panel");
    const track = area?.firstElementChild;
    if (!area || !grip || !toolbar || !panel || !track) return;
    const sticky = panel.querySelector<HTMLElement>(":scope > header");
    const measure = () => {
      if (!area.clientWidth || !panel.clientHeight) return;
      const available = panel.clientHeight - (sticky?.offsetHeight ?? 0)
        - toolbar.offsetHeight - grip.offsetHeight - 26;
      const content = track.getBoundingClientRect().height + area.offsetHeight - area.clientHeight;
      const max = Math.max(minimum, Math.floor(Math.min(available, content)));
      const normal = clamp(Math.min(310, window.innerHeight * .39), max);
      // A smaller window or shorter plan only clips the preference temporarily.
      setBounds(old => old.max === max && old.normal === normal ? old : { max, normal });
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const node of [area, panel, toolbar, track, grip, sticky]) if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [axis]);

  function showControls() {
    const toolbar = bar.current, grip = handle.current;
    const panel = toolbar?.closest<HTMLElement>(".library-panel");
    if (!panel || !toolbar || !grip || !panel.clientHeight) return;
    const box = panel.getBoundingClientRect();
    const top = panel.querySelector(":scope > header")?.getBoundingClientRect().bottom ?? box.top;
    if (grip.getBoundingClientRect().bottom > box.bottom - 4 || toolbar.getBoundingClientRect().top < top)
      panel.scrollTop += toolbar.getBoundingClientRect().top - top - 6;
  }

  useLayoutEffect(() => {
    // When the window shrinks, keep both controls in reach while the user is
    // adjusting the timeline. Do not disturb people reading the list below.
    if (!drag.current && (handle.current === document.activeElement || bar.current?.contains(document.activeElement))) {
      showControls();
    }
  }, [max, normal]);

  function apply(next: Size) {
    setSize(next);
    try {
      if (next === undefined) window.localStorage.removeItem(preference);
      else window.localStorage.setItem(preference, String(next));
    } catch { /* Saving layout is optional. */ }
    requestAnimationFrame(showControls);
  }

  function cancel() {
    drag.current = null;
    setPreview(undefined);
  }
  function resize(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (d?.id !== event.pointerId) return;
    const pixels = clamp(d.start + event.clientY - d.y, max);
    if (event.type === "pointermove") setPreview(pixels);
    else {
      cancel();
      if (pixels !== d.start) apply(pixels);
    }
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    const by = event.shiftKey ? 8 : laneHeight;
    switch (event.key) {
      case "ArrowUp": apply(clamp(height - by, max)); break;
      case "ArrowDown": apply(clamp(height + by, max)); break;
      case "Home": apply(minimum); break;
      case "End": apply("max"); break;
      case "Enter": case " ": apply(undefined); break;
      case "Escape": cancel(); break;
      default: return;
    }
    event.preventDefault();
  }
  const toggle = expanded ? (uiText(locale, "restoreDefaultHeight")) :
    (uiText(locale, "expandTimelineVertically"));
  const hint = uiText(locale, "dragUpOrDownDoubleClickToRestore");

  return <div className="timeline-viewport" data-resizing={preview !== undefined}>
    <div ref={bar} className="build-tools timeline-heading">
      {tools}
      <button type="button" className="lib-button timeline-expand" disabled={!expanded && height >= max}
        title={toggle} aria-label={toggle} aria-controls={id} aria-pressed={expanded}
        onClick={() => apply(expanded ? undefined : "max")}>
        <LibraryIcon name={expanded ? "contract" : "expand"} />
      </button>
    </div>
    <div className="build-axis" id={id} ref={axis} style={{ maxHeight: height }}>{children}</div>
    <div ref={handle} className="timeline-grip" role="separator" aria-orientation="horizontal"
      title={hint} tabIndex={0} aria-controls={id} aria-label={uiText(locale, "timelineHeight")}
      aria-valuenow={height} aria-valuemin={minimum} aria-valuemax={max}
      aria-valuetext={height + (uiText(locale, "pixelSuffix"))} onKeyDown={key}
      onDoubleClick={() => apply(undefined)}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, y: event.clientY, start: height };
      }}
      onPointerMove={resize} onPointerUp={resize} onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <span />
    </div>
  </div>;
}
