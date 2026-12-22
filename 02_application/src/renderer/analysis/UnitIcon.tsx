import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { unitLabel } from "./replay.js";
import catalog from "../../../resources/sc2-unit-icons.json" with { type: "json" };
import registry from "../../../resources/postmatch-icons/registry.json" with { type: "json" };

// Only Vite-bundled images are allowed. The unit name never becomes a path or URL.
const files = import.meta.glob<string>("../../../resources/postmatch-icons/*.png", {
  query: "?url", import: "default", eager: true,
});
const local = import.meta.glob<string>("../../../resources/sc2-icons-local/*.png", {
  query: "?url", import: "default", eager: true,
});
const portraits = new Map(Object.entries({ ...catalog.versus, ...catalog.other, ...catalog.upgrades })
  .map(([unit, file]) => [unit.toUpperCase(), file]));
const mapPortraits = new Map(Object.entries(catalog.map));
const icons = new Map(Object.entries({ ...files, ...local }).map(([path, url]) => [path.split("/").at(-1)?.slice(0, -4), url]));
const aliases = new Map(Object.entries(registry.aliases));

export function iconUrl(name: string) {
  const key = name.toUpperCase();
  const local = portraits.get(key);
  return (local && icons.get(local)) || icons.get(aliases.get(key) ?? key);
}

/** Load at most once per texture per replay. No requests originate in the paint loop. */
export async function loadPortraits(names: Set<string>) {
  const byUrl = new Map<string, Promise<HTMLImageElement | undefined>>();
  const result = new Map<string, HTMLImageElement>();
  await Promise.all([...names].map(async name => {
    // Some original list portraits show only part of the building. For
    // the map prefer a complete silhouette when that local variant exists.
    const url = icons.get(mapPortraits.get(name) ?? "") ?? iconUrl(name);
    if (!url) return;
    if (!byUrl.has(url)) {
      const img = new Image();
      img.src = url;
      byUrl.set(url, img.decode().then(() => img, () => undefined));
    }
    const image = await byUrl.get(url);
    if (image) result.set(name, image);
  }));
  return result;
}

export function UnitIcon({ name }: { name: string }) {
  const url = iconUrl(name);
  return url ? <img src={url} alt="" draggable={false} className="unit-icon" /> : null;
}

/** Compact lists remain distinguishable on machines without a local icon import. */
export function CatalogIcon({ name }: { name: string }) {
  const url = iconUrl(name);
  if (url) return <img src={url} alt="" draggable={false} className="unit-icon" />;
  const short = name.replace(/Level[123]$/i, "").replace(/([a-z])([A-Z])/g, "$1 $2").split(" ");
  const text = short.length > 1 ? short.map(x => x[0]).join("").slice(-3) : name.slice(0, 3);
  return <i className="unit-icon icon-abbr" aria-hidden="true">{text.toUpperCase()}</i>;
}

export function ResearchLevel({ name }: { name: string }) {
  return /level[123]$/i.test(name) ? <b>+{name.at(-1)}</b> : null;
}

export function ArmyIcons({ types, locale }: { types: ReadonlyMap<string, number>; locale: AppLanguage }) {
  const sorted = [...types].filter(([key]) => iconUrl(key)).sort((a,b) => b[1] - a[1]);
  return <div className="army-icons">
    {sorted.slice(0, 5).map(([name,n]) => <span key={name} data-unit={name} title={unitLabel(name, locale) + " ×" + n} aria-label={unitLabel(name, locale) + " ×" + n}>
      <UnitIcon name={name} /><b>{n}</b>
    </span>)}
  </div>;
}
