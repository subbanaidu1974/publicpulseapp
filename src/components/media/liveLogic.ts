/** Pure helpers for the Live tab (S-297): channel order, the automatic start and the player's messages. No network, no storage. */
import type { LiveChannel } from "../../api/mediahub";
import { DEFAULT_LIVE_IDS, youtubeIdOf, youtubeLiveChannelOf } from "./playerLogic";

export type LiveRow = LiveChannel & { lang?: string | null };

/** Channels seen to play in an embed come first, then the earlier defaults, then DD News. */
export const LIVE_PRIORITY: readonly string[] = ["cand-live-abn", "cand-live-v6", ...DEFAULT_LIVE_IDS.filter((id) => id !== "cand-live-abn"), "cand-live-ddnews"];
/** How many channels the automatic start may try before it stops. */
export const AUTO_TRIES = 5;
/** How long to wait for "playing" before offering another way to watch. */
export const STALL_MS = 12_000;

export const LIVE_GROUPS = ["te", "in", "en", "other"] as const;
export type LiveGroup = (typeof LIVE_GROUPS)[number];

const TELUGU_IDS: readonly string[] = [...DEFAULT_LIVE_IDS, "cand-live-v6"];

/** Telugu, then Hindi and other Indian languages, then English. A channel with no language recorded goes last unless it is a known Telugu one. */
export function groupOf(c: Pick<LiveRow, "id" | "name_en" | "lang">): LiveGroup {
  if (c.lang === "te") return "te";
  if (c.lang === "en") return "en";
  if (c.lang) return "in";
  return TELUGU_IDS.includes(c.id) || /\btelugu\b/i.test(c.name_en) ? "te" : "other";
}

const rank = (id: string) => { const i = LIVE_PRIORITY.indexOf(id); return i < 0 ? LIVE_PRIORITY.length : i; };

export function orderLive<T extends LiveRow>(list: T[]): T[] {
  return [...list].sort((a, b) => LIVE_GROUPS.indexOf(groupOf(a)) - LIVE_GROUPS.indexOf(groupOf(b)) || rank(a.id) - rank(b.id) || a.name_en.localeCompare(b.name_en, "en"));
}

/** The ordered list cut into its non-empty language groups. */
export function groupLive<T extends LiveRow>(list: T[]): { group: LiveGroup; channels: T[] }[] {
  const ordered = orderLive(list);
  return LIVE_GROUPS.map((group) => ({ group, channels: ordered.filter((c) => groupOf(c) === group) })).filter((g) => g.channels.length > 0);
}

export const playable = (c: Pick<LiveRow, "stream_url" | "health_ok">): boolean => !!c.stream_url && c.health_ok !== false;

/** The channels the tab may start by itself, best first. One an admin gave a specific video link goes ahead: the per-channel live embed often answers "unavailable". */
export function autoCandidates<T extends LiveRow>(list: T[]): T[] {
  const known = LIVE_PRIORITY.map((id) => list.find((c) => c.id === id)).filter((c): c is T => !!c && playable(c));
  const specific = (c: T) => !youtubeLiveChannelOf(c.stream_url!);
  return [...known.filter(specific), ...known.filter((c) => !specific(c))];
}

/** The first of the first AUTO_TRIES candidates that has not failed; when all of them failed, the last one tried. Null when there is no candidate. */
export function autoPick<T extends { id: string }>(candidates: T[], failed: ReadonlySet<string>): T | null {
  const tries = candidates.slice(0, AUTO_TRIES);
  return tries.find((c) => !failed.has(c.id)) ?? tries[tries.length - 1] ?? null;
}

/** The next channel after `id` (wrapping) that can be played and has not failed, else null. */
export function nextChannel<T extends LiveRow>(ordered: T[], id: string, failed: ReadonlySet<string>): T | null {
  const at = ordered.findIndex((c) => c.id === id);
  const around = at < 0 ? ordered : [...ordered.slice(at + 1), ...ordered.slice(0, at)];
  return around.find((c) => playable(c) && !failed.has(c.id)) ?? null;
}

/** The part of the embed address after /embed/, ending ready for more parameters; null when the stream is not on YouTube. */
export function youtubeEmbedOf(streamUrl: string | null): string | null {
  if (!streamUrl) return null;
  const channel = youtubeLiveChannelOf(streamUrl);
  if (channel) return `live_stream?channel=${channel}&`;
  const id = youtubeIdOf(streamUrl);
  return id ? `${id}?` : null;
}

/** What a message from YouTube's embed player says: the video cannot be played, it is playing, or nothing we act on. */
export function playerSignal(data: unknown): "error" | "playing" | null {
  let m: { event?: unknown; info?: unknown } | null;
  try { m = typeof data === "string" ? JSON.parse(data) : (data as typeof m); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.event === "onError") return "error";
  if (m.event === "onStateChange") return m.info === 1 ? "playing" : null;
  if (m.event === "infoDelivery" || m.event === "initialDelivery") return (m.info as { playerState?: unknown } | null | undefined)?.playerState === 1 ? "playing" : null;
  return null;
}
