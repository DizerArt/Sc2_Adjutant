import { createRoot } from "react-dom/client";
import { AppShell } from "./components/AppShell.js";
import { initializeDesktopBridge } from "./platform/tauri-bridge.js";
import "./styles/app.css";
import "./styles/race-profile.css";
import "./styles/responsive.css";
import "./styles/voice.css";
import "./styles/analysis.css";
import "./styles/roster.css";
import "./styles/upgrades.css";
import "./styles/library.css";
import "./styles/build-timeline.css";
import "./styles/strategy-tags.css";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Root element not found.");
}

void initializeDesktopBridge().then(() => {
  createRoot(rootElement).render(<AppShell />);
}).catch((error: unknown) => {
  console.error("Desktop initialization failed", error);
  const language = navigator.language.split("-")[0];
  rootElement.textContent = language === "ru" ? "Не удалось запустить приложение. Перезапустите SC2 Adjutant."
    : language === "de" ? "Die App konnte nicht gestartet werden. Starte SC2 Adjutant erneut."
    : "The app could not start. Restart SC2 Adjutant.";
});

