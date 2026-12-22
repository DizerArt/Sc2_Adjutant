import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import type { AnalysisBridge, Battle } from "../../shared/ipc/analysis.js";
import { clock, mapControls, profilePid, shownName, teamColor, unitLabel, viewport, type Frame, type Replay } from "./replay.js";
import { loadPortraits, UnitIcon } from "./UnitIcon.js";
import { markerAt, paint, type Marker, type Layers } from "./map-painter.js";
import { mapVision } from "./fog.js";
import type { Positions } from "./positions.js";
import { FogControl, type Perspective } from "./FogControl.js";

const maxZoom = 16;
const origin = { zoom: 1, dx: 0, dy: 0 };
type Props = {
  api: AnalysisBridge; replay: Replay; frame: Frame; tick: number; locale: AppLanguage; active: boolean;
  zones: Battle[]; jump: number; positions?: Positions; playerName?: string;
};

export function ReplayMap({ api, replay, frame, tick, locale, zones, jump, active, positions, playerName }: Props) {
  const lastSample = positions?.lastTick;
  const precise = lastSample !== undefined;
  const panel = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLCanvasElement>(null);
  const markers = useRef<ReturnType<typeof paint>>([]);
  const drag = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const [pointer, setPointer] = useState<{x: number; y: number} | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0, ratio: 1 });
  const [pan, setPan] = useState(origin);
  const [perspective, setPerspective] = useState<Perspective>(null);
  const players = replay.data.players;
  const teams = useMemo(() => {
    const localPid = profilePid(players, playerName);
    const localTeam = players.find(p => p.pid === localPid)?.team;
    return replay.labels.map((label, team) => team === localTeam ? label + (uiText(locale, "youLabel")) : label);
  }, [replay.labels, players, playerName, locale]);
  const combined = teams.length !== 2 ? (uiText(locale, "allPlayers"))
    : players.length === 2 ? (uiText(locale, "bothPlayers")) : (uiText(locale, "bothTeams"));
  const changeVision = useCallback((next: Perspective) => {
    setPointer(null);
    setPerspective(next);
  }, []);
  const vision = useMemo(() => perspective === null ? null : mapVision(replay, perspective, positions),
    [perspective, replay, positions]);
  const visible = useMemo(() => vision?.(frame, tick, zones), [vision, frame, tick, zones]);
  const [layers, setLayers] = useState<Layers>({ army: true, worker: true, building: true, other: true, losses: true });
  const [portraits, setPortraits] = useState(new Map<string, HTMLImageElement>());
  useEffect(() => {
    let live = true;
    const names = new Set(replay.data.story.events.filter(e => e.unit).map(e => e.unit));
    void loadPortraits(names).then(result => { if (live) setPortraits(result); });
    return () => { live = false; };
  }, [replay]);
  const [image, setImage] = useState<string>();
  const [pending, setPending] = useState(replay.data.map_background.status === "ready");
  const [tooltip, setTooltip] = useState<Marker | null>(null);
  const bg = replay.data.map_background;
  const { width, height, ratio } = size;
  const { side, inset, centerY } = useMemo(() => mapControls(replay.bounds, width, height), [replay, width, height]);
  const camera = useMemo(() => viewport(replay.bounds, width, height - inset, pan.zoom, pan.dx, pan.dy + inset),
    [replay, width, height, inset, pan]);

  useEffect(() => {
    if (bg.status !== "ready") return;
    let live = true;
    let url = "";
    void api.map(bg.image_sha256).then(bytes => {
      if (!live) return;
      url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      const img = new Image();
      img.src = url;
      return img.decode().then(() => { if (live) setImage(url); });
    }).catch(() => { if (live) setImage(undefined); }).finally(() => { if (live) setPending(false); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [api, bg]);

  useLayoutEffect(() => {
    if (!active || !panel.current) return;
    const element = panel.current;
    let lastSize: typeof size | undefined;
    const resize = () => {
      const current = { width: element.clientWidth, height: element.clientHeight, ratio: Math.min(3, window.devicePixelRatio || 1) };
      if (current.width === lastSize?.width && current.height === lastSize.height && current.ratio === lastSize.ratio) return;
      lastSize = current;
      setSize(current);
      setPan(origin);
      setPointer(null);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener("resize", resize);
    return () => { observer.disconnect(); window.removeEventListener("resize", resize); };
  }, [active]);
  useEffect(() => { if (jump) { setPan(origin); setPointer(null); } }, [jump]);

  useLayoutEffect(() => {
    markers.current = [];
    if (!active || !width || !height) return;
    const canvas = surface.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx || !canvas) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    markers.current = paint({ ctx, camera, width, height, replay, tick, layers, portraits, terrain: Boolean(image),
      frame: visible?.frame ?? frame, zones: visible?.zones ?? zones, fog: visible?.sources });
  }, [active, camera, width, height, ratio, frame, replay, tick, layers, image, zones, portraits, visible]);

  // Moving the pointer should not repaint the whole map.
  useLayoutEffect(() => {
    setTooltip(pointer && active ? markerAt(markers.current, pointer) : null);
  }, [pointer, active, frame, layers, camera, visible]);

  function limit(zoom: number, x: number, y: number) {
    const maxX = camera.width * zoom / pan.zoom / 2, maxY = camera.height * zoom / pan.zoom / 2;
    return zoom <= 1 ? origin : { zoom, dx: Math.min(maxX, Math.max(-maxX, x)), dy: Math.min(maxY, Math.max(-maxY, y)) };
  }
  function scale(factor: number, x = width / 2, y = centerY) {
    const zoom = Math.min(maxZoom, Math.max(1, pan.zoom * factor));
    const k = zoom / pan.zoom;
    setPan(limit(zoom, pan.dx * k + (x - width / 2) * (1 - k), pan.dy * k + (y - centerY) * (1 - k)));
    setPointer(null);
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
      const start = drag.current;
      setPan(limit(pan.zoom, start.dx + e.clientX - start.x, start.dy + e.clientY - start.y));
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    setPointer({ x: e.clientX - rect.left, y: e.clientY - rect.top });
  }
  const groups = new Map<string, { count: number; team: number; observed: number; unit: string; estimate: boolean }>();
  if (pointer && tooltip) for (const unit of tooltip.units) {
    const owner = replay.data.players.find(p => p.pid === unit.pid);
    const key = shownName(owner?.name ?? "") + " · " + unitLabel(unit.name, locale)
      + (unit.hallucination ? (uiText(locale, "hallucinationLabel")) : "") + (unit.ready ? "" : " …");
    const previous = groups.get(key);
    groups.set(key, { unit: unit.name, estimate: unit.source === "estimate" || Boolean(previous?.estimate), team: unit.team, count: (previous?.count ?? 0) + 1, observed: Math.max(previous?.observed ?? 0, unit.observed) });
  }
  const hasIllusions = useMemo(() => replay.data.story.events.some(e => e.hallucination), [replay]);
  const illusions = hasIllusions && layers.other
    ? (visible?.frame ?? frame).units.filter(u => u.hallucination && u.x !== null && u.y !== null).length : 0;
  const types = [
    ["army", "Marine", uiText(locale, "army")], ["worker", "SCV", uiText(locale, "workers")],
    ["building", "CommandCenter", uiText(locale, "structures")], ["other", "Larva", uiText(locale, "other")],
    ["losses", "×", uiText(locale, "losses")],
  ] as const;
  const visibleRows = Math.max(1, Math.min(10, Math.floor((height - 49) / 21)));
  const extraRows = Math.max(0, groups.size - visibleRows);
  const tooltipHeight = Math.min(visibleRows, groups.size) * 21 + 45;
  const source = pending ? (uiText(locale, "loadingTerrain"))
    : !image ? (uiText(locale, "trackerGrid"))
    : bg.status === "ready" && bg.source_kind === "minimap" ? (uiText(locale, "minimap"))
    : (uiText(locale, "terrain"));
  return <section className="replay-field">
    <div ref={panel} className="map-surface" data-tools={side ? "side" : "top"} data-view="top" data-fog={visible ? "on" : "off"}
      data-terrain={pending ? "pending" : image ? "ready" : "grid"}>
      {image && <img alt="" draggable={false} src={image} style={{ left: camera.left, top: camera.top, width: camera.width, height: camera.height }} />}
      <canvas ref={surface} width={Math.round(width * ratio)} height={Math.round(height * ratio)} data-units={frame.units.length} data-portraits={portraits.size} data-tracking={precise ? "sc2" : "tracker"}
        data-zones={(visible?.zones ?? zones).filter(b => b.x !== null && b.y !== null).map(b => b.id).join(",")}
        data-visible-units={(visible?.frame ?? frame).units.length} data-hallucinations={layers.other ? illusions : 0}
        aria-label={(uiText(locale, "topDownMap")) + " · " + replay.data.map + " · " + clock(tick / replay.hz)
          + (visible ? (uiText(locale, "estimatedVision")) + (typeof perspective === "number" ? teams[perspective] : combined) : "")}
        onWheel={e => {
          const rect = e.currentTarget.getBoundingClientRect();
          scale(e.deltaY < 0 ? 1.24 : 1 / 1.24, e.clientX - rect.left, e.clientY - rect.top);
        }}
        onPointerMove={move}
        onPointerDown={e => {
          if (e.button !== 0 || pan.zoom === 1) return;
          setPointer(null);
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, dx: pan.dx, dy: pan.dy };
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onPointerLeave={() => setPointer(null)}
        onDoubleClick={() => setPan(origin)}
        style={{ cursor: pan.zoom === 1 ? "crosshair" : "grab" }}
      />
      <FogControl locale={locale} teams={teams} combined={combined} value={perspective} onChange={changeVision} />
      <div className="map-tools">
        <button type="button" disabled={pan.zoom >= maxZoom} aria-label={uiText(locale, "zoomIn")} onClick={() => scale(1.35)}>+</button>
        <button type="button" disabled={pan.zoom <= 1} aria-label={uiText(locale, "zoomOut")} onClick={() => scale(1 / 1.35)}>−</button>
        <button type="button" title={uiText(locale, "fitMap")} aria-label={uiText(locale, "fitMap")} onClick={() => setPan(origin)}>⛶</button>
      </div>
      {pointer && tooltip && groups.size > 0 && <div className="map-tooltip" role="tooltip"
        style={{ left: Math.max(4, Math.min(tooltip.x + 14, width - 255)), top: Math.max(4, Math.min(tooltip.y + 14, height - tooltipHeight)) }}>
        {[...groups].slice(0, visibleRows).map(([name, group]) => <div key={name}>
          <span style={{ color: teamColor(group.team) }}><UnitIcon name={group.unit} />{group.count > 1 && group.count + " × "}{name}</span>
          <time>{group.estimate && "≈ "}{clock(group.observed / replay.hz)}</time>
        </div>)}
        <small>{uiText(locale, "lastObservedTime")}{extraRows > 0 && (uiText(locale, "plusMarker")) + extraRows}</small>
      </div>}
    </div>
    <div className="map-legend">
      <div className="layer-switches">
        {types.map(([key, portrait, label]) => <button key={key} type="button" aria-pressed={layers[key]}
          onClick={() => setLayers(l => ({ ...l, [key]: !l[key] }))}>{key === "losses" ? <b>×</b> : <UnitIcon name={portrait} />}{label}</button>)}
      </div>
      {hasIllusions && <small className="illusion-key" style={{ visibility: illusions ? "visible" : "hidden" }} title={uiText(locale, "hallucinationsProvideVisionTheOtherLayerAndRoster")}>
        <i aria-hidden="true" /><span>{uiText(locale, "hallucinations")}</span> {illusions}
      </small>}
      <span title={uiText(locale, "fadedUnitsShowALastKnownPositionGold")}>
        {source} · {precise ? (tick > lastSample ? (uiText(locale, "sc2Until")) + clock(lastSample / replay.hz)
          : (uiText(locale, "sc2Data"))) : (uiText(locale, "fadedLastSeen"))}
      </span>
    </div>
  </section>;
}
