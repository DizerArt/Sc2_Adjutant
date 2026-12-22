import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText } from "../messages.js";
import type { CacheTarget } from "../../shared/ipc/analysis.js";

// The analysis view stays mounted behind Settings to preserve the cursor.
// Drop the affected in-memory data after a purge, even on a hidden map.
const changes = new Set<(target: CacheTarget) => void>();

export function onCacheClear(listener: (target: CacheTarget) => void) {
  changes.add(listener);
  return () => { changes.delete(listener); };
}

export function forgetCache(target: CacheTarget) {
  for (const listener of changes) listener(target);
}

export function formatSize(bytes: number, locale: AppLanguage) {
  const scale = bytes >= 1e9 ? 3 : bytes >= 1e6 ? 2 : bytes >= 1000 ? 1 : 0;
  const digits = scale > 1 ? 2 : scale;
  const size = (bytes / (1000 ** scale)).toLocaleString(uiText(locale, "numberLocale"), { maximumFractionDigits: digits });
  return size + " " + (locale === "ru" ? ["Б", "КБ", "МБ", "ГБ"] : ["B", "KB", "MB", "GB"])[scale];
}
