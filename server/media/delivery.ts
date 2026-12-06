/**
 * How public media objects are handed out (S-261). A public object's key holds the hash of its content (`public/<sha256>-<id>.<ext>`), so the bytes
 * behind a key never change and a cache may keep them. Two ways to reach one:
 *   - MEDIA_PUBLIC_BASE_URL set (a CDN or the bucket's public host): `<base>/<key>`, cached for a year. A takedown then needs the CDN purged.
 *   - otherwise a signed link to this API (`GET /civic/media/blob`), valid for one to two hours, identical for everyone within the hour so that it
 *     caches, and checked against the row on every request, so a takedown stops it at once.
 */
import { LocalObjectStore, type ObjectStore } from "./objectStore";

export const SIGN_BUCKET_MS = 3_600_000;
export const SIGN_TTL_SECONDS = 7200;
export const YEAR_SECONDS = 365 * 24 * 3600;

export const cdnBase = (): string | null => {
  const v = (process.env.MEDIA_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  return /^https:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(v) ? v : null;
};

/** `public, max-age=<seconds>, immutable` for a response whose bytes cannot change under the URL. */
export const immutableCache = (seconds: number): string => `public, max-age=${Math.max(0, Math.floor(seconds))}, immutable`;

/** The URL of a ready public object (or one of its variant keys), or null when the store cannot make one. */
export async function publicUrl(store: ObjectStore, key: string, contentType: string, now: Date = new Date()): Promise<string | null> {
  const base = cdnBase();
  if (base) return `${base}/${key}`;
  if (!(store instanceof LocalObjectStore)) return null;
  const bucketStart = new Date(Math.floor(now.getTime() / SIGN_BUCKET_MS) * SIGN_BUCKET_MS);
  return (await store.presignGet(key, { expiresInSeconds: SIGN_TTL_SECONDS, contentType, now: bucketStart })).url;
}
