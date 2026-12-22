import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AnalysisBridge, PositionStatus } from "../../shared/ipc/analysis.js";
import type { Replay } from "./replay.js";
import { onCacheClear } from "./cache.js";
import { decodePositions, type Positions } from "./positions.js";

type Action = "positionStatus" | "refinePositions" | "cancelPositions";
type Status = PositionStatus | { status: "loading" };
const errors: Record<string, [string, string, string]> = {
  game_missing: ["No local StarCraft II installation found.", "Не найдена локальная установка StarCraft II.", "Keine lokale Installation von StarCraft II gefunden."],
  game_version: ["This replay needs a different SC2 version. Check for game updates.", "Версия SC2 не подходит для этого реплея. Проверьте обновления игры.", "Dieses Replay benötigt eine andere SC2-Version. Prüfe, ob ein Spielupdate verfügbar ist."],
  game_build: ["Missing SC2 build", "Не установлена версия SC2", "Fehlende SC2-Version"],
  game_map: ["SC2 could not load the replay or its map. File observations are still available.", "SC2 не смог загрузить реплей или его карту. Доступны отметки из файла.", "SC2 konnte das Replay oder die Karte nicht laden. Die im Replay gespeicherten Positionen sind weiterhin verfügbar."],
  game_launch: ["Could not start the background SC2 process.", "Не удалось запустить фоновый расчёт SC2.", "SC2 konnte im Hintergrund nicht gestartet werden."],
  game_timeout: ["SC2 timed out. Try again later.", "SC2 долго не отвечает. Повторите расчёт позже.", "SC2 reagiert nicht. Versuche es später erneut."],
  game_mismatch: ["SC2 diverged from the replay. Positions were not saved.", "Расчёт SC2 разошёлся с реплеем. Координаты не сохранены.", "Der Spielverlauf in SC2 weicht vom Replay ab. Die Positionen wurden nicht gespeichert."],
  position_source: ["Reopen the original replay file to calculate positions.", "Заново откройте исходный файл реплея для расчёта.", "Öffne die Originaldatei erneut, um die Positionen zu berechnen."],
  position_cache: ["Could not read or save positions. Try calculating them again.", "Не удалось прочитать или сохранить координаты. Повторите расчёт.", "Die Positionen konnten nicht gelesen oder gespeichert werden. Berechne sie erneut."],
  position_limit: ["This match has too many position samples.", "Слишком много координат для одного матча.", "Dieses Spiel enthält zu viele Positionsdaten."],
  position_busy: ["Wait for the previous calculation to finish.", "Дождитесь завершения предыдущего расчёта.", "Warte, bis die laufende Berechnung abgeschlossen ist."],
  game_stream: ["Calculation interrupted. You can still use the replay observations.", "Расчёт прерван. Можно продолжать анализ по данным файла.", "Berechnung abgebrochen. Die Positionen aus dem Replay bleiben verfügbar."],
};

// Status checks only observe the cache and native queue. Opening a replay never starts SC2.
// Do not let a delayed status or binary response replace a newer request.
export function usePositionTracking(api: AnalysisBridge | undefined, replay: Replay | null, active: boolean) {
  const id = replay?.data.id;
  const duration = replay?.data.elapsed_gameloops;
  const [result, setResult] = useState<{id: string; positions: Positions}>();
  const [status, setStatus] = useState<Status>({status: "loading"});
  const [dismissed, setDismissed] = useState(false);
  const request = useRef(0);
  const working = status.status === "running" || status.status === "stopping" || status.status === "queued";
  const update = useCallback(async (action: Action) => {
    if (!api || !id || !duration) return;
    const token = ++request.current;
    if (action !== "positionStatus") {
      setDismissed(false);
      setStatus(action === "cancelPositions" ? {status:"stopping"} : {status:"running",percent:0});
    }
    try {
      const current = await api[action](id);
      if (token !== request.current) return;
      if (current.status === "ready") {
        const bytes = await api.positions(id);
        if (token !== request.current) return;
        setResult({ id, positions: decodePositions(bytes, duration) });
      }
      setStatus(current);
    } catch (reason) {
      if (token === request.current) setStatus({status: "error", code: reason instanceof Error ? reason.message : String(reason)});
    }
  }, [api, id, duration]);

  useEffect(() => {
    setStatus({status:"loading"});
    setResult(undefined);
    setDismissed(false);
    void update("positionStatus");
    return () => { ++request.current; };
  }, [update]);

  useEffect(() => onCacheClear(target => {
    if (target === "coach") return;
    ++request.current;
    setResult(undefined);
    setDismissed(false);
    setStatus({ status: "idle" });
  }), []);

  useEffect(() => {
    // A watcher job may begin after the replay was opened. Completed
    // positions never need polling. Do not query hidden maps.
    if (!active || !id || (!working && status.status !== "idle")) return;
    const timer = window.setTimeout(() => void update("positionStatus"), working ? 700 : 3200);
    return () => window.clearTimeout(timer);
  }, [active, id, working, status, update]);

  return { status, update, positions: result && result.id === id ? result.positions : undefined,
    error: !dismissed && status.status === "error" ? errors[status.code] ?? errors.game_stream : null,
    dismiss: () => setDismissed(true) };
}

export function PositionControl({ tracking, locale }: { tracking: ReturnType<typeof usePositionTracking>; locale: AppLanguage }) {
  const { status, positions, update } = tracking;
  if (status.status === "unavailable") return null;
  if (positions && status.status === "ready") {
    const title = uiText(locale, "localSc2SnapshotsForThisMatch");
    return <span className="position-control saved" data-positions="ready" role="status" title={title + positions.frames.toLocaleString(locale)}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10l5 5 9-10" /></svg>
      {uiText(locale, "sc2Positions")}
    </span>;
  }
  if (status.status === "running" || status.status === "stopping" || status.status === "queued") {
    const busy = status.status === "stopping";
    const cancel = uiText(locale, "cancelCalculation");
    const percent = status.status === "running" ? status.percent : 0;
    return <div className="position-control progress" data-positions={status.status}>
      <span>{status.status === "queued" ? (uiText(locale, "queuedLabel")) : busy ? (uiText(locale, "stopping")) : percent ? "SC2 · " + percent + "%" : (uiText(locale, "startingSc2"))}</span>
      <button type="button" disabled={busy} title={cancel} aria-label={cancel} onClick={() => void update("cancelPositions")}>×</button>
      {!busy && <progress max={100} value={percent || undefined} aria-label={uiText(locale, "positionCalculation")} />}
    </div>;
  }
  return <button className="position-control review-button" data-positions={status.status} type="button"
    disabled={status.status === "loading"} onClick={() => void update("refinePositions")}
    title={uiText(locale, "runSc2InTheBackgroundOnceAndSave")}>
    <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.3" /><path d="M10 1v5m0 8v5M1 10h5m8 0h5" /></svg>
    {uiText(locale, "refinePositions")}
  </button>;
}

export function PositionWarning({ tracking, locale }: {tracking: ReturnType<typeof usePositionTracking>; locale: AppLanguage}) {
  const { status, error, dismiss } = tracking;
  if (!error || status.status !== "error") return null;
  const build = status.build;
  return <div role="alert" className="replay-warning">
    <div>{error[localeIndex(locale)]}{build ? " " + build + (uiText(locale, "theMapUsesReplayObservationsNoGameFiles")) : ""}</div>
    <button type="button" aria-label={uiText(locale, "dismiss")} onClick={dismiss}>×</button>
  </div>;
}
