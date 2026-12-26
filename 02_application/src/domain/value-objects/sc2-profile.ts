import { createStableEntityId } from "./entity-id.js";

/** A toon identifies a ladder profile, including its realm. Never coerce
 * the profile number to JS Number: it can exceed Number.MAX_SAFE_INTEGER.
 * SC2 also uses a shared zero id for computer players. */
export function validToon(value?: string): string | undefined {
  const match = value?.trim().match(/^([1-9]\d*)-S2-([1-9]\d*)-([1-9]\d*)$/i);
  return match && `${match[1]}-S2-${match[2]}-${match[3]}` || undefined;
}

export function replayProfileUrl(value?: string): string | undefined {
  const toon = validToon(value);
  return toon && "https://starcraft2.blizzard.com/profile/" + toon.replace("-S2-", "/").replace("-", "/");
}

export function profileOpponentId(value: string): string {
  const url = replayProfileUrl(value);
  if (!url) throw new Error("Missing SC2 profile");
  return createStableEntityId("opponent", url);
}

export function toonFromProfileId(id: string): string | undefined {
  const match = id.match(/^(?:candidate_opponent-|opponent_)(?:https-starcraft2-blizzard-com-profile|battlenet-starcraft-profile)-(\d+)-(\d+)-(\d+)(?:-|$)/i);
  return match ? validToon(`${match[1]}-S2-${match[2]}-${match[3]}`) : undefined;
}

export function toonFromProfileUrl(value?: string): string | undefined {
  const match = value?.trim().match(/^https?:\/\/starcraft2\.blizzard\.com\/(?:[a-z]{2}-[a-z]{2}\/)?profile\/(\d+)\/(\d+)\/(\d+)\/?$/i);
  return match ? validToon(`${match[1]}-S2-${match[2]}-${match[3]}`) : undefined;
}
