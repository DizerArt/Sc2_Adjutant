export const RACES = ["Terran", "Zerg", "Protoss", "Random", "Unknown"] as const;

export type Race = (typeof RACES)[number];

const NORMALIZED_RACES: Record<string, Race> = {
  terran: "Terran",
  terr: "Terran",
  // replay.details contains names in the language of the recording client.
  "테란": "Terran", "人类": "Terran", "人類": "Terran", "терран": "Terran",
  "терраны": "Terran", terraner: "Terran", terranie: "Terran",
  t: "Terran",
  zerg: "Zerg",
  "저그": "Zerg", "异虫": "Zerg", "虫族": "Zerg", "蟲族": "Zerg",
  "зерг": "Zerg", "зерги": "Zerg", zergi: "Zerg",
  z: "Zerg",
  protoss: "Protoss",
  "프로토스": "Protoss", "星灵": "Protoss", "神族": "Protoss",
  "протосс": "Protoss", "протоссы": "Protoss", protosi: "Protoss",
  prot: "Protoss",
  p: "Protoss",
  random: "Random",
  rand: "Random",
  r: "Random"
};

export function normalizeRace(value: unknown): Race {
  if (typeof value !== "string") {
    return "Unknown";
  }

  const key = value.trim().toLowerCase();
  return Object.hasOwn(NORMALIZED_RACES, key) ? NORMALIZED_RACES[key] : "Unknown";
}
