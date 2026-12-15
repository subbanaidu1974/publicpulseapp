/** Pure helpers for the free media player (S-227). No network, no storage: nothing here remembers what a person played. */
export interface MediaSource { url: string; label: string; height?: number; type?: string }

/** Lowest-quality source first when the person asked for low data, otherwise the highest. Sources without a height count as 0. */
export function pickSource(sources: MediaSource[], lowData: boolean): MediaSource | null {
  if (!sources.length) return null;
  const sorted = [...sources].sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  return lowData ? sorted[0] : sorted[sorted.length - 1];
}

export const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
export type Speed = (typeof SPEEDS)[number];
export const isSpeed = (n: number): n is Speed => (SPEEDS as readonly number[]).includes(n);

/** Audio versus video from the file type or, failing that, its name. Anything else is refused. */
export function kindOf(name: string, mime: string): "audio" | "video" | null {
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  if (["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"].includes(ext)) return "audio";
  if (["mp4", "m4v", "webm", "ogv", "mov"].includes(ext)) return "video";
  return null;
}

/** "m:ss" or "h:mm:ss" for the visible time read-out. */
export function clock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(r).padStart(2, "0")}`;
}

/** A YouTube video id from a pasted link (watch, short, embed, live or youtu.be), else null. Pure: nothing is fetched. */
export function youtubeIdOf(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const h = u.hostname.toLowerCase();
  let id = "";
  if (h === "youtu.be") id = u.pathname.slice(1);
  else if (h === "www.youtube.com" || h === "youtube.com" || h === "m.youtube.com" || h === "www.youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v") ?? "";
    else { const m = /^\/(shorts|embed|live)\/([^/]+)/.exec(u.pathname); id = m ? m[2] : ""; }
  }
  return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/** A YouTube channel id from a channel live address (youtube.com/channel/UC.../live), else null: the channel's current live stream plays in YouTube's own embed. Pure. */
export function youtubeLiveChannelOf(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || !(h === "www.youtube.com" || h === "youtube.com")) return null;
  const m = /^\/channel\/(UC[A-Za-z0-9_-]{22})\/live\/?$/.exec(u.pathname);
  return m ? m[1] : null;
}

/** One row of the Watch playlist: our own broadcast video (plays from its file) or a YouTube video (plays in YouTube's own embed). */
export interface WatchEntry { key: string; id?: string; kind: "own" | "youtube"; title: string; by: string; src: string; media?: "video" | "audio"; note?: string | null; when?: string | null; at?: string | null; captions?: { lang: "en" | "te"; url: string }[]; poster?: string; hls?: string; renditions?: { url: string; type?: string; height?: number }[] }
/** Own videos first (newest first as given), then YouTube news; the same YouTube video is listed once. No history, no recommendation: the order is fixed. */
export function buildPlaylist(own: WatchEntry[], yt: WatchEntry[]): WatchEntry[] {
  const seen = new Set<string>();
  return [...own, ...yt].filter((e) => (seen.has(e.key) ? false : (seen.add(e.key), true)));
}
/** The entry after (or before) the current one, wrapping at the ends. Null when the list is empty. */
export function stepEntry(list: WatchEntry[], key: string | null, dir: 1 | -1): WatchEntry | null {
  if (!list.length) return null;
  const i = list.findIndex((e) => e.key === key);
  return list[i < 0 ? (dir === 1 ? 0 : list.length - 1) : (i + dir + list.length) % list.length];
}

/** How far back the Watch list reaches for YouTube news videos. Our own approved videos are not filtered by age. */
export const WATCH_RECENT_HOURS = 12;
/** Keeps YouTube entries posted within the last WATCH_RECENT_HOURS (an entry with no valid time is dropped); own entries pass through. Pure. */
export function recentOnly(list: WatchEntry[], now: number = Date.now(), hours: number = WATCH_RECENT_HOURS): WatchEntry[] {
  const from = now - hours * 3_600_000;
  return list.filter((e) => { if (e.kind !== "youtube") return true; const t = e.at ? Date.parse(e.at) : NaN; return Number.isFinite(t) && t >= from && t <= now + 300_000; });
}

/** The Telugu news channels tried first, in order, for the channel the Live tab starts with. */
export const DEFAULT_LIVE_IDS = ["cand-live-abn", "cand-live-tv9", "cand-live-ntv", "cand-live-sakshi", "cand-live-10tv", "cand-live-tv5", "cand-live-mahaa"] as const;
/** The channel the Live tab starts on its own: the first of DEFAULT_LIVE_IDS that is in the list and playable, else null (nothing starts by itself). Pure. */
export function defaultLive<T extends { id: string; stream_url: string | null; health_ok: boolean | null }>(list: T[]): T | null {
  const ok = DEFAULT_LIVE_IDS.map((id) => list.find((x) => x.id === id)).filter((c): c is T => !!c && !!c.stream_url && c.health_ok !== false);
  // A channel an admin gave a specific video link goes first: the per-channel live embed often answers "unavailable".
  return ok.find((c) => !youtubeLiveChannelOf(c.stream_url!)) ?? ok[0] ?? null;
}

/** The most recently posted entry (by its time), else null when no entry has a valid time. Pure. */
export function latestEntry(list: WatchEntry[]): WatchEntry | null {
  let best: WatchEntry | null = null, bestT = -Infinity;
  for (const e of list) { const t = e.at ? Date.parse(e.at) : NaN; if (t > bestT) { best = e; bestT = t; } }
  return best;
}

/** The entry after `key` in the list as shown, without wrapping: the list plays through once. Null at the end, or when `key` is not in the list. Pure. */
export function followingEntry(list: WatchEntry[], key: string): WatchEntry | null {
  const i = list.findIndex((e) => e.key === key);
  return i < 0 ? null : list[i + 1] ?? null;
}

/** True for a message from YouTube's embed player saying the video finished or cannot be played (so the list should move on). Pure. */
export function youtubeFinished(data: unknown): boolean {
  let m: { event?: unknown; info?: unknown };
  try { m = typeof data === "string" ? JSON.parse(data) : (data as typeof m); } catch { return false; }
  if (!m || typeof m !== "object") return false;
  if (m.event === "onError") return true;
  if (m.event === "onStateChange") return m.info === 0;
  return m.event === "infoDelivery" && (m.info as { playerState?: unknown } | null)?.playerState === 0;
}

/** The sections of the Media tab, each with its own address: #/media (news), #/media/watch, #/media/live, #/media/ours (S-296). */
export const MEDIA_SECTIONS = ["news", "watch", "live", "ours"] as const;
export type MediaSection = (typeof MEDIA_SECTIONS)[number];
/** The section an address names, else null (so "#/media-admin" and every other route are left alone). Pure. */
export function parseMediaHash(hash: string): MediaSection | null {
  const m = /^#\/media(?:\/([a-z]+))?\/?$/.exec(hash);
  if (!m) return null;
  return m[1] === undefined ? "news" : MEDIA_SECTIONS.find((s) => s === m[1]) ?? null;
}
export const mediaHash = (s: MediaSection): string => (s === "news" ? "#/media" : `#/media/${s}`);

/** The language choice above the headlines (S-294). "all" also keeps items whose language is not known. */
export const NEWS_LANGS = ["all", "te", "en"] as const;
export type NewsLang = (typeof NEWS_LANGS)[number];
export const filterByLang = <T extends { lang?: string | null }>(items: T[], choice: NewsLang): T[] => (choice === "all" ? items : items.filter((i) => i.lang === choice));
/** The News tab shows headlines; videos belong to Watch. Pure. */
export const headlinesOnly = <T extends { youtube: string | null }>(items: T[]): T[] => items.filter((i) => !i.youtube);

/** Watch draws this many rows at a time (S-295). */
export const WATCH_PAGE = 30;
/** How many rows to draw: `limit`, stretched by whole pages so the row in the stage is always in the list. Pure. */
export function rowsToDraw(list: { key: string }[], current: string | null, limit: number): number {
  const i = current === null ? -1 : list.findIndex((e) => e.key === current);
  const need = i < limit ? limit : Math.ceil((i + 1) / WATCH_PAGE) * WATCH_PAGE;
  return Math.min(need, list.length);
}

/** While the first read of the feeds is running, an empty list is asked for again every 10 s, for 2 minutes. */
export const RETRY_EVERY_MS = 10_000;
export const RETRY_FOR_MS = 120_000;
export const retrySoon = (empty: boolean, unread: boolean, elapsedMs: number): boolean => empty && unread && elapsedMs < RETRY_FOR_MS;
