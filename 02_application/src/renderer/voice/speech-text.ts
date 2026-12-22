import type { AppLanguage } from "../../domain/entities/app-settings.js";

const russian: Record<string, string> = {
  MMR: "эм эм эр", ММР: "эм эм эр", APM: "эй пи эм", АПМ: "эй пи эм", SC2: "Старкрафт два", SCV: "эс си ви"
};
const english: Record<string, string> = {
  MMR: "M M R", ММР: "M M R", APM: "A P M", АПМ: "A P M", SC2: "StarCraft two", SCV: "S C V"
};

const german: Record<string, string> = {
  MMR: "M M R", ММР: "M M R", APM: "A P M", АПМ: "A P M", SC2: "Starcraft zwei", SCV: "W B F", WBF: "W B F"
};

// Keep one inference bounded even if a note contains a very long unbroken line.
// Pauses between sentences keep the pace intelligible on small speakers.
export function speechChunks(source: string, language: AppLanguage, limit = 160): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError("Invalid speech chunk limit");
  const clean = source.normalize("NFC").replace(/\s+/g, " ").trim();
  const words = { ru: russian, en: english, de: german }[language];
  const text = clean.replace(/(?<![\p{L}\d_])(?:MMR|ММР|APM|АПМ|SC2|SCV|WBF)(?![\p{L}\d_])/giu,
    token => words[token.toUpperCase()] ?? token);
  const chunks: string[] = [];
  for (let sentence of text.split(/(?<=[.!?…])\s+/u)) {
    while (sentence.length > limit) {
      let boundary = sentence.lastIndexOf(" ", limit);
      if (boundary < limit / 2) boundary = limit;
      if (/[\uD800-\uDBFF]/.test(sentence.charAt(boundary - 1))) boundary--;
      chunks.push(sentence.slice(0, boundary));
      sentence = sentence.slice(boundary).trim();
    }
    if (sentence) chunks.push(sentence);
  }
  return chunks.filter(chunk => /[\p{L}\p{N}]/u.test(chunk));
}

export interface PhonemeMap {
  phoneme_id_map: Record<string, number[]>;
  vowel_clusters?: string[][];
}

// Newer Piper models can use a single id for a diphthong. The installed
// eSpeak frontend returns individual IPA tokens and an older fixed id table.
export function phonemeIds(phonemes: string[], config: PhonemeMap): number[] {
  const table = config.phoneme_id_map;
  const ids = [...table["^"], ...table["_"]];
  for (let i = 0; i < phonemes.length; i++) {
    const cluster = config.vowel_clusters?.find(parts =>
      parts.length > 1 && parts.every((token, offset) => token === phonemes[i + offset]));
    const joined = cluster && table[cluster.join("")];
    const value = joined ?? table[phonemes[i]];
    if (joined && cluster) i += cluster.length - 1;
    if (value) ids.push(...value, ...table["_"]);
  }
  ids.push(...table["$"]);
  return ids;
}
