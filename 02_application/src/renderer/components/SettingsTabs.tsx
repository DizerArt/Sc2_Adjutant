import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Translator } from "../i18n.js";

const sections = [
  { id: "playerProfile", label: "settings.playerProfile", icon: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2" },
  { id: "diagnostics", label: "nav.diagnostics", icon: "M2 12h5l3-9 4 18 3-9h5" },
  { id: "voice", label: "header.voiceTitle", icon: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6" },
  { id: "analysis", label: "nav.analysis", icon: "M3 19V5l6-2 6 2 6-2v14l-6 2-6-2-6 2ZM9 3v14m6-12v14" },
  { id: "coach", label: "analysis.coach", icon: "M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4ZM20 2v4m-2-2h4" },
] as const;

type SettingsTab = (typeof sections)[number]["id"];
type SettingsPanels = Readonly<Record<Exclude<SettingsTab, "analysis">, ReactNode> & { analysis?: ReactNode }>;

export function SettingsTabs({ t, initialTab = "playerProfile", ...panels }: SettingsPanels & {
  readonly t: Translator;
  readonly initialTab?: SettingsTab;
}) {
  const id = useId();
  const tabs = sections.filter(tab => tab.id !== "analysis" || panels.analysis != null);
  const [selected, setSelected] = useState(() => Math.max(0, tabs.findIndex(tab => tab.id === initialTab)));

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      case "ArrowLeft": next = (selected + tabs.length - 1) % tabs.length; break;
      case "ArrowRight": next = (selected + 1) % tabs.length; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    event.currentTarget.querySelectorAll("button")[next]?.focus();
  }

  return (
    <section className="settings-view">
      <div className="tab-switcher settings-tabs" data-count={tabs.length} role="tablist"
        aria-label={t("header.settingsTitle")} onKeyDown={navigate}>
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            id={`${id}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={selected === index}
            aria-controls={`${id}-panel-${tab.id}`}
            tabIndex={selected === index ? 0 : -1}
            data-active={selected === index}
            onClick={() => setSelected(index)}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
              fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d={tab.icon} />
            </svg>
            {t(tab.label)}
          </button>
        ))}
      </div>
      {/* Retain each form and its scroll position across tab changes. */}
      {tabs.map((tab, index) => (
        <div
          key={tab.id}
          id={`${id}-panel-${tab.id}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${tab.id}`}
          hidden={selected !== index}
          className="settings-tab-panel"
        >
          {selected === index || (tab.id !== "coach" && tab.id !== "analysis") ? panels[tab.id] : null}
        </div>
      ))}
    </section>
  );
}
