import type { NewsItem } from "../../api/mediahub";
import type { RenditionV2, VideoV2 } from "../../api/mediaV2";
import type { WatchEntry } from "./playerLogic";

/** Pure helpers for the Watch and News tabs on the v2 lists (S-307). No network. */

/** An address safe to put in src: an https or http address, or a path on this site. Anything else (javascript:, data:, empty) is left out. */
export function safeUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  const s = u.trim();
  if (!s || s.length > 2048) return null;
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  try { const p = new URL(s); return p.protocol === "https:" || p.protocol === "http:" ? s : null; } catch { return null; }
}

/** The processed copies that have a usable address, in the order given. A missing, empty or malformed list gives []: never an error. */
export function cleanRenditions(list: unknown): { url: string; type?: string; height?: number }[] {
  if (!Array.isArray(list)) return [];
  const out: { url: string; type?: string; height?: number }[] = [];
  for (const r of list as Partial<RenditionV2>[]) {
    const url = safeUrl(r?.url);
    if (!url) continue;
    out.push({ url, ...(typeof r?.type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(r.type) ? { type: r.type } : {}), ...(typeof r?.height === "number" && r.height > 0 ? { height: r.height } : {}) });
  }
  return out;
}

/** Add a page to what is already listed, keeping the order and dropping anything already there (so a page read twice shows nothing twice). */
export function appendUnique<T extends { id: string }>(have: T[], page: T[]): T[] {
  const seen = new Set(have.map((x) => x.id));
  return [...have, ...page.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)))];
}

/** The headlines of a v2 news page: videos belong to Watch. */
export const headlinePage = (items: NewsItem[]): NewsItem[] => items.filter((i) => !i.youtube);

/** A library video as a row of the Watch playlist. The poster, the manifest and the processed copies are included only when they have a usable address. */
export function libraryEntry(v: VideoV2, lang: string, when: (iso: string) => string): WatchEntry {
  const poster = safeUrl(v.poster_url), hls = safeUrl(v.manifest_url), renditions = cleanRenditions(v.renditions);
  const captions = (Array.isArray(v.captions) ? v.captions : []).filter((c) => (c?.lang === "en" || c?.lang === "te") && safeUrl(c.url));
  return {
    key: "own:" + v.id, kind: "own", title: (lang === "te" && v.title_te) || v.title_en, by: v.source, src: v.media_url, media: v.media_type === "audio" ? "audio" : "video",
    note: (lang === "te" && v.note_te) || v.note_en, when: v.live_at ? when(v.live_at) : null, at: v.live_at,
    ...(poster ? { poster } : {}), ...(hls ? { hls } : {}), ...(renditions.length ? { renditions } : {}), ...(captions.length ? { captions } : {}),
  };
}
