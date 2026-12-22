import { useCallback, useEffect, useRef, useState } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { ComposeUpdate, UpdateBridge } from "../../shared/ipc/updates.js";
import { uiText } from "../messages.js";

type Available = Extract<ComposeUpdate, { status: "available" }>;
type Phase = "idle" | "checking" | "downloading" | "installing" | "offline" | "current"
  | "updateNetwork" | "updateInvalid" | "updateFailed";

export function useComposeUpdates(api?: UpdateBridge) {
  const [available, setAvailable] = useState<Available>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState(0);
  const [canInstall, setCanInstall] = useState<boolean>();
  const pending = useRef<"background" | "manual" | undefined>(undefined);

  const check = useCallback(async (install: boolean) => {
    if (!api) return;
    if (pending.current) {
      // Remember a click while the silent startup check is in flight. Never
      // start concurrent installers or turn a timer into an install request.
      if (install && pending.current === "background") {
        pending.current = "manual";
        setPhase("checking");
      }
      return;
    }
    pending.current = install ? "manual" : "background";
    if (install) setPhase("checking");
    try {
      let result = await api.check(install);
      if (!install && pending.current === "manual" && result.status === "available" && result.canInstall) {
        result = await api.check(true);
      }
      if ("canInstall" in result) setCanInstall(result.canInstall);
      setAvailable(result.status === "available" ? result : undefined);
      setPhase(result.status === "available" ? "idle" : result.status);
    } catch (error) {
      // A transient failure in the background must not hide an announced release.
      if (pending.current === "manual") setPhase(String(error).includes("update_invalid") ? "updateInvalid" :
        String(error).includes("update_failed") ? "updateFailed" : "updateNetwork");
    } finally {
      pending.current = undefined;
    }
  }, [api]);

  useEffect(() => {
    if (!api) return;
    const stop = api.onProgress(value => {
      setPhase("downloading");
      setPercent(value);
    });
    const checkLater = () => { void check(false); };
    const first = window.setTimeout(checkLater, 2500);
    const interval = window.setInterval(checkLater, 6 * 60 * 60 * 1000);
    return () => { stop(); window.clearTimeout(first); window.clearInterval(interval); };
  }, [api, check]);

  return { supported: !!api, phase, available, percent, check, canInstall };
}

export type UpdateState = ReturnType<typeof useComposeUpdates>;

export function UpdateButton({ state, locale, detail = false }: {
  state: UpdateState; locale: AppLanguage; detail?: boolean;
}) {
  const { phase, available, percent } = state;
  if (!state.supported) return null;
  const error = phase === "updateFailed" || phase === "updateInvalid" || phase === "updateNetwork";
  const busy = phase === "checking" || phase === "downloading" || phase === "installing";
  const localOnly = (available?.canInstall ?? state.canInstall) === false;
  const text = error ? uiText(locale, phase) :
    phase === "checking" ? uiText(locale, "checkUpdates") :
    phase === "downloading" ? percent === 100 ? uiText(locale, "updateCheckingFile") : percent + "%" :
    phase === "installing" ? uiText(locale, "updateInstalling") :
    phase === "offline" ? uiText(locale, "updateOffline") :
    available ? uiText(locale, "updateAvailable") + " · " + available.version + " · " +
      Math.ceil(available.bytes / 1048576) + " MB" :
    phase === "current" ? uiText(locale, "noUpdate") : uiText(locale, "checkNow");
  const hint = localOnly ? uiText(locale, "updateDev") : uiText(locale, "updateRestarts");
  return <div className={detail ? "compose-update-info" : "compose-update"}
    data-available={!!available} data-error={error}>
    <button className="sidebar-update-link" type="button" title={phase === "offline" ? text : text + "\n" + hint}
      disabled={busy || phase === "offline"} onClick={() => void state.check(true)}>
      {error ? uiText(locale, "retryUpdate") : busy ? (phase === "downloading" ? percent + "%" : "…") :
        localOnly && detail ? uiText(locale, "checkNow") : phase === "current" && !detail ? "✓ " + uiText(locale, "updateAction")
        : uiText(locale, "updateAction")}
      {available && !busy && !error && !localOnly && <span>{available.version}</span>}
    </button>
    {(detail || available || error || busy) && <span role="status">{text}</span>}
    {detail && phase !== "offline" && <small>{hint}</small>}
  </div>;
}
