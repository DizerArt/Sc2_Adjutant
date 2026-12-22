import fixture from "../../src-tauri/tests/fixtures/storage-parity.json" with { type: "json" };
import { defaultAppSettings, updateAppSettings } from "../../src/domain/entities/app-settings.js";
import { createTauriBridge } from "../../src/renderer/platform/tauri-bridge.js";
import type { SaveSettingsRequest } from "../../src/shared/ipc/contracts.js";

/** Only for the browser preview. A reload discards all local changes. */
export function previewBridge() {
  const { expectedOpponents: opponents, expectedMatches: matches } = structuredClone(fixture.csv);
  let settings = updateAppSettings(defaultAppSettings(), {
    playerName: "ReviewPlayer", language: "ru", region: "eu", defaultRace: "Protoss",
    externalSourcesEnabled: false, voice: { enabled: false },
  });
  let monitoring = true;
  let watching = false;
  const items = () => matches.map((match) => ({
    match, opponent: opponents.find((item) => item.id === match.opponentId) ?? null,
  }));
  function handle(command: string, payload: unknown) {
    const id = (payload as { matchId?: string } | null)?.matchId;
    switch (command) {
      case "getAppVersion": return { version: "PREVIEW" };
      case "getSettings": return { settings };
      case "saveSettings": {
        const input = payload as SaveSettingsRequest;
        settings = updateAppSettings(settings, {
          ...input, externalSourcesEnabled: false, overlayEnabled: false, voice: { ...input.voice, enabled: false },
        });
        return { settings };
      }
      case "getDiagnostics": return {
        checkedAt: new Date().toISOString(), overallStatus: "warning",
        items: [{ name: "Preview", status: "warning", message: "Тестовые данные. Игра и голосовые модели отключены." }],
      };
      case "listOpponents": return { opponents };
      case "listOpponentCandidates": return { candidates: [] };
      case "listMatches": return { items: items() };
      case "getMatchDetails": {
        const item = items().find(({ match }) => match.id === id);
        return { details: item ? {
          ...item, mapName: item.match.map, playedAt: item.match.playedAt, durationSeconds: item.match.durationSeconds,
          players: [], graphs: [], buildOrders: [], parseError: "Синтетический матч без файла реплея.",
        } : null };
      }
      case "toggleMatchFavorite": {
        const match = matches.find((entry) => entry.id === id);
        if (!match) throw Error("Unknown synthetic match");
        match.favorite = !match.favorite;
        return { match };
      }
      case "getMonitoringStatus": case "startMonitoring": case "stopMonitoring":
        if (command !== "getMonitoringStatus") monitoring = command === "startMonitoring";
        return monitoring ? {
          running: true, lastSavedMatchId: matches[0].id,
          currentSession: { active: true, mode: "ranked-1v1", detectedAt: opponents[0].createdAt,
            players: [{ name: settings.playerName, race: "Protoss", isUser: true },
              { name: opponents[0].nickname, race: "Terran", isUser: false }] },
        } : { running: false };
      case "getReplayWatcherStatus": case "startReplayWatcher": case "stopReplayWatcher":
        if (command !== "getReplayWatcherStatus") watching = command === "startReplayWatcher";
        return { running: watching };
      case "listAvailableVoices": return { available: [] };
      case "revealReplay": throw Error("replay_missing");
      case "showOverlay": case "hideOverlay": case "setCompactWindow":
      case "minimizeWindow": case "closeWindow": return;
      default: throw Error("Available in desktop Compose only");
    }
  }
  const bridge = createTauriBridge({
    async invoke<T>(command: string, payload: unknown) { return structuredClone(handle(command, payload)) as T; },
    async listen() { return () => {}; },
  });
  return { ...bridge, getWindowState: undefined, toggleMaximizeWindow: undefined, toggleFullscreenWindow: undefined };
}
