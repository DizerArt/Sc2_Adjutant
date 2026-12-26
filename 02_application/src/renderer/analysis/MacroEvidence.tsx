import { Fragment, type ReactNode } from "react";
import type { AppLanguage } from "../../domain/entities/app-settings.js";
import type { CoachPreviewData } from "../../shared/ipc/analysis.js";
import { uiText } from "../messages.js";

type Props = {
  data: CoachPreviewData; locale: AppLanguage;
  seek: (stamp: string) => ReactNode; time: (stamp: string) => ReactNode;
};

// Tracker snapshots have a tick we can seek to. Engine orders have independent
// timestamps and should not snap to a nearby seven-second economy observation.
export function MacroEvidence({ data, locale, seek, time }: Props) {
  const { you, opponents } = data.comparison;
  const windows = data.position_summary?.production_windows;
  if (!you.spending && !opponents?.[0]?.spending && !windows) return null;
  const seconds = (value: number) => value + uiText(locale, "secondsSuffix");
  return <details className="evidence-values macro-evidence">
    <summary>{uiText(locale, "macroEvidence")}</summary>
    {(["you", "opponent"] as const).map(role => {
      const flow = (role === "you" ? you : opponents?.[0])?.spending;
      const orders = windows?.[role];
      if (!flow && !orders) return null;
      const reserve = flow?.check_bank_with_room;
      const drop = flow?.first_drop_after_max;
      const stall = orders?.cc_progress_stall;
      return <section key={role}>
        <strong style={{ color: role === "you" ? "var(--own)" : "var(--other)" }}>{uiText(locale, role)}</strong>
        <dl>
          {flow && <><dt>{uiText(locale, "peakUsedSupply")}</dt><dd>{flow.peak_used}</dd></>}
          {flow?.first_used_200 && <><dt>{uiText(locale, "timeAtFullSupply")}</dt>
            <dd>{seek(flow.first_used_200)}{flow.approx_at_200_s > 0 && <> · ≈ {seconds(flow.approx_at_200_s)}</>}</dd></>}
          {drop && <><dt>{uiText(locale, "supplyRecovery")}</dt><dd>{seek(drop.at)} · {drop.used}</dd>
            {drop.back_to_190 && <><dt>{uiText(locale, "backTo190")}</dt><dd>{seek(drop.back_to_190)}</dd></>}</>}
          {reserve && <><dt>{uiText(locale, "mineralsWithRoom")} ≥ {reserve.min_minerals}</dt>
            <dd>{seek(reserve.from)} – {seek(reserve.through)}</dd></>}
          {(["workers", "army"] as const).map(kind => {
            const activity = orders?.[kind];
            if (!activity) return null;
            const gap = activity.longest_internal_gap;
            return <Fragment key={kind}>
              <dt>{uiText(locale, kind)}</dt><dd>{seconds(activity.seconds_with_any_active)} / {time(activity.checked_through)}</dd>
              {gap && <><dt>{uiText(locale, "productionGap")}</dt><dd>{time(gap[0])} – {time(gap[1])}</dd></>}
            </Fragment>;
          })}
          {stall && <><dt>{uiText(locale, "commandCenterStall")}</dt><dd>{time(stall.from)} – {time(stall.through)}</dd></>}
        </dl>
      </section>;
    })}
    {(you.spending || opponents?.[0]?.spending) && <small>{uiText(locale, "observedBank")}</small>}
    {windows && <small>{uiText(locale, "observedActivity")}</small>}
  </details>;
}
