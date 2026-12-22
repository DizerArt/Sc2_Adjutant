import type { AppLanguage } from "../../domain/entities/app-settings.js";
import { uiText, localeIndex } from "../messages.js";
import { morphContainer } from "./army.js";
import type { ProductionOrder } from "../../shared/ipc/analysis.js";
import type { Frame } from "./replay.js";
import { unitLabel } from "./replay.js";

const research: Record<string, [string, string, string]> = {
  stimpack: ["Stimpack", "Стим", "Stimpack"],
  shieldwall: ["Combat Shield", "Щиты мариков", "Kampfschild"],
  punishergrenades: ["Concussive Shells", "Замедление мародёров", "Schockmunition"],
  highcapacitybarrels: ["Infernal Pre-Igniter", "Синее пламя", "Infernalischer Zünder"],
  drillclaws: ["Drilling Claws", "Бур мин", "Bohrkrallen"],
  cyclonelockondamageupgrade: ["Mag-Field Accelerator", "Лок-он циклонов", "Magnetfeldbeschleuniger"],
  liberatoragrangeupgrade: ["Advanced Ballistics", "Дальность либераторов", "Verbesserte Ballistik"],
  smartservos: ["Smart Servos", "Смарт-сервы", "Intelligente Servos"],
  medivaccaduceusreactor: ["Caduceus Reactor", "Реактор медиваков", "Caduceus-Reaktor"],
  bansheecloak: ["Banshee Cloak", "Инвиз банши", "Banshee-Tarnung"],
  bansheespeed: ["Hyperflight Rotors", "Скорость банши", "Hyperflugrotoren"],
  personalcloaking: ["Personal Cloaking", "Инвиз гостов", "Persönliche Tarnung"],
  interferencematrix: ["Interference Matrix", "Матрица рейвена", "Interferenzmatrix"],
  hisecautotracking: ["Hi-Sec Auto Tracking", "Дальность турелей", "Automatische Zielerfassung"],
  terranbuildingarmor: ["Structure Armor", "Броня зданий", "Gebäudepanzerung"],
  battlecruiserenablespecializations: ["Yamato Cannon", "Ямато", "Yamato-Kanone"],
  warpgateresearch: ["Warp Gate", "Варпгейт", "Warptor"],
  blinktech: ["Blink", "Блинк", "Teleportation"],
  charge: ["Charge", "Чардж", "Sturmangriff"],
  adeptpiercingattack: ["Resonating Glaives", "Глейвы адептов", "Resonanzgleven"],
  extendedthermallance: ["Extended Thermal Lance", "Дальность колоссов", "Verlängerte Thermallanze"],
  psistormtech: ["Psionic Storm", "Шторм", "Psi-Sturm"],
  darktemplarblinkupgrade: ["Shadow Stride", "Блинк ДТ", "Schattenschritt"],
  graviticdrive: ["Gravitic Drive", "Скорость призмы", "Gravitationsantrieb"],
  observergraviticbooster: ["Gravitic Boosters", "Скорость обсервера", "Gravitationsverstärker"],
  tempestgroundattackupgrade: ["Tectonic Destabilizers", "Урон темпестов по зданиям", "Tektonische Destabilisatoren"],
  voidrayspeedupgrade: ["Flux Vanes", "Скорость войдреев", "Flusskondensatoren"],
  phoenixrangeupgrade: ["Anion Pulse-Crystals", "Дальность фениксов", "Anionen-Impulskristalle"],
  zerglingmovementspeed: ["Metabolic Boost", "Спид лингов", "Metabolismusschub"],
  zerglingattackspeed: ["Adrenal Glands", "Адреналин лингов", "Adrenalindrüsen"],
  overlordspeed: ["Pneumatized Carapace", "Спид оверов", "Pneumatischer Panzer"],
  glialreconstitution: ["Glial Reconstitution", "Спид роучей", "Glia-Regeneration"],
  centrificalhooks: ["Centrifugal Hooks", "Спид бейнов", "Zentrifugalhaken"],
  burrow: ["Burrow", "Закопка", "Eingraben"],
  tunnelingclaws: ["Tunneling Claws", "Подкоп роучей", "Tunnelkrallen"],
  evolvemuscularaugments: ["Muscular Augments", "Спид гидры", "Muskelverstärkung"],
  evolvegroovedspines: ["Grooved Spines", "Дальность гидры", "Stachelprofil"],
  chitinousplating: ["Chitinous Plating", "Броня ультры", "Chitinpanzer"],
  anabolicsynthesis: ["Anabolic Synthesis", "Спид ультры", "Anabole Synthese"],
  neuralparasite: ["Neural Parasite", "Нейрал", "Neuralparasit"],
  microbialshroud: ["Microbial Shroud", "Завеса инфесторов", "Mikrobenschleier"],
  frenzy: ["Frenzy", "Рывок гидры", "Raserei"],
  lurkerrange: ["Seismic Spines", "Дальность люркеров", "Seismische Stacheln"],
  diggingclaws: ["Adaptive Talons", "Закопка люркеров", "Adaptive Krallen"]
};

const lines: Record<string, [string, string, string]> = {
  terraninfantry: ["Infantry", "пехоты", "Infanterie"], terranvehicle: ["Vehicle", "меха", "Fahrzeug"],
  terranship: ["Ship", "авиации", "Schiffs"], terranvehicleandship: ["Vehicle & ship", "меха и авиации", "Fahrzeug- und Schiffs"],
  protossground: ["Ground", "земли", "Boden"], protossair: ["Air", "воздуха", "Luft"],
  zergmelee: ["Melee", "мили", "Nahkampf"], zergmissile: ["Missile", "рейнджа", "Fernkampf"],
  zergground: ["Ground", "земли", "Boden"], zergflyer: ["Flyer", "воздуха", "Flieger"]
};

export function isResearch(name: string): boolean {
  const lower = name.toLowerCase();
  if (Object.hasOwn(research, lower)) return true;
  const line = lower.match(/^([a-z]+?)(weapons?|armors?|shields?)level[1-3]$/);
  return !!line && (Object.hasOwn(lines, line[1]) || (line[1] === "protoss" && line[2] === "shields"));
}

export function researchLabel(name: string, locale: AppLanguage) {
  const lower = name.toLowerCase();
  if (Object.hasOwn(research, lower)) return research[lower][localeIndex(locale)];
  const level = lower.match(/^([a-z]+?)(weapons?|armors?|shields?)level([1-3])$/);
  if (level) {
    const [, faction, what, n] = level;
    if (what.startsWith("shield")) return (uiText(locale, "shields")) + n;
    if (Object.hasOwn(lines, faction)) {
      const [en, rus, de] = lines[faction];
      const attack = what.startsWith("weapon");
      if (locale === "de") return de + (attack ? "waffen" : "panzerung") + " +" + n;
      return (locale === "ru" ? (attack ? "Атака " : "Броня ") + rus : en + (attack ? " weapons" : " armor")) + " +" + n;
    }
  }
  return unitLabel(name, locale).replace(/ Level(\d)$/, " +$1");
}

export type Group = {
  name: string;
  kind: ProductionOrder["kind"];
  count: number;
  queued: boolean;
  progress: (number | null)[];
};

function completion(order: ProductionOrder, tick: number, exact: boolean, duration: number) {
  if (order.queued) return null;
  if (!exact) return order.end <= duration ? (tick - order.start) / (order.end - order.start) : null;
  const samples = order.samples;
  if (!samples || samples.length < 2 || (samples.length === 2 && !samples[1])) return null;
  let lo = 0, hi = samples.length / 2;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid * 2] <= tick) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return null;
  const i = 2 * (lo - 1);
  const a = samples[i], value = samples[i + 1];
  if (i + 2 >= samples.length || samples[i + 2] - a > 24) return value / 1000;
  return (value + (samples[i + 3] - value) * (tick - a) / (samples[i + 2] - a)) / 1000;
}

export function productionAt(rows: readonly ProductionOrder[], tick: number, duration: number, exact: boolean,
  units: Frame["units"] = []) {
  const players = new Map<number, Map<string, Group>>();
  function add(row: ProductionOrder) {
    let list = players.get(row.pid);
    if (!list) players.set(row.pid, list = new Map());
    const key = row.kind + "/" + row.name + "/" + row.queued;
    let group = list.get(key);
    if (!group) list.set(key, group = { name: row.name, kind: row.kind, queued: row.queued, count: 0, progress: [] });
    group.count += row.count;
    group.progress.push(completion(row, tick, exact, duration));
  }
  for (const order of rows) {
    if (order.start <= tick && tick < order.end) add(order);
  }
  if (!exact && !rows.length) {
    // Older caches or an unavailable command protocol still expose SUnitInit.
    for (const u of units) {
      if (!u.ready && !u.hallucination && !morphContainer.test(u.name)) {
        add({
          pid: u.pid, name: u.name, kind: u.category === "building" ? "building" : "unit",
          start: u.tick, end: duration + 1, count: 1, queued: false
        });
      }
    }
  }
  return players;
}
