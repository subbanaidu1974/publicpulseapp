import { CivicApiError, tokenStore } from "./civic";
import type { NewsItem } from "./mediahub";

/**
 * Public media API v2 (S-270, S-307): the news list and the video library a page at a time, with a validator.
 * The server answers with `Cache-Control: no-store`, so the browser keeps no copy of its own. This client keeps the last answer for each address
 * (and the ETag that came with it) in memory, sends the ETag back as If-None-Match, and on 304 hands over the copy it kept: a revisit costs a
 * request with no body. The copy lives only in this page's memory; it is dropped on sign-in and sign-out.
 */
const BASE = "/api/v1/civic";

export interface NewsPageV2 {
  items: NewsItem[]; digest: NewsItem[]; sources: { id: string; name_en: string; name_te: string | null; stale: boolean }[];
  /** Null on the last page (also undefined where a server predating v2 answered without paging). */
  next_cursor?: string | null;
}
/** A processed copy of a video. The server lists none here (the manifest names them); the shape is read defensively and anything without a usable address is left out. */
export interface RenditionV2 { url: string; label?: string | null; height?: number | null; type?: string | null }
export interface VideoV2 {
  id: string; kind: "link"; title_en: string; title_te: string | null; source: string; live_at: string; media_url: string; media_type: "video" | "audio";
  note_en: string | null; note_te: string | null; transcript: string | null;
  poster_url: string | null; manifest_url: string | null; renditions: RenditionV2[]; duration_ms: number | null;
  /** Only while video serving is on and the item has captions. */
  captions?: { lang: "en" | "te"; url: string }[];
}
export interface VideoPageV2 { items: VideoV2[]; next_cursor: string | null }
export interface Fetched<T> { body: T; /** True when the server answered 304 and the kept copy was used. */ revalidated: boolean }

const MAX_KEPT = 40;
const kept = new Map<string, { etag: string; body: unknown }>();
/** Forget every kept answer (a new sign-in is a new reader). */
export const forgetKept = (): void => kept.clear();
if (typeof window !== "undefined") window.addEventListener("pp-session", forgetKept);

async function getKept<T>(path: string, auth: boolean): Promise<Fetched<T>> {
  const headers: Record<string, string> = {};
  const tok = tokenStore.get();
  if (tok && auth) headers.authorization = `Bearer ${tok}`;
  const had = kept.get(path);
  if (had) headers["if-none-match"] = had.etag;
  let res: Response;
  try { res = await fetch(`${BASE}${path}`, { headers }); } catch { throw new CivicApiError("network", 0, "network"); }
  if (res.status === 304 && had) return { body: had.body as T, revalidated: true };
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const e = (data as { error?: string | { code?: string; message?: string } } | null)?.error;
    const code = typeof e === "string" ? e : e?.code ?? "error";
    throw new CivicApiError(typeof e === "object" && e?.message ? e.message : code, res.status, code);
  }
  const etag = res.headers.get("etag");
  if (etag) {
    kept.delete(path); kept.set(path, { etag, body: data });
    while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
  } else kept.delete(path);
  return { body: data as T, revalidated: false };
}

const qs = (o: Record<string, string | number | undefined>): string => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join("&")}` : "";
};

export const mediaV2 = {
  /** One page of the news (headlines and videos together, newest first). Pass the `next_cursor` of the page before to read the next. */
  news: (o: { state?: string; limit?: number; cursor?: string | null } = {}) =>
    getKept<NewsPageV2>(`/media/news${qs({ limit: o.limit ?? 30, cursor: o.cursor ?? undefined, state: o.state })}`, false),
  /** One page of the video library (signed-in members). */
  videos: (o: { limit?: number; cursor?: string | null } = {}) =>
    getKept<VideoPageV2>(`/media/videos${qs({ limit: o.limit ?? 20, cursor: o.cursor ?? undefined })}`, true),
};
