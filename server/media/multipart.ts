/**
 * Uploads in parts (S-306), for an S3-compatible store and only when MEDIA_MULTIPART_UPLOADS=1 (off by default).
 *
 *   start      createUpload asks for a file larger than one part: the ticket carries one signed address per part (the exact size of each part is
 *              signed, so the bucket refuses any other) and no single upload address.
 *   join       the client sends the parts straight to the bucket and then completes the upload with the number and ETag of each; the bucket joins
 *              them (completeMultipart), and from there the upload is an ordinary one (found in quarantine, hashed, scanned).
 *   abort      the owner can throw an unfinished upload away (abortUpload); an upload nobody finished is thrown away by sweepMultipart after the same
 *              window as any unattached upload (24 hours), and a bucket-side upload no row knows is thrown away too. Parts of an unfinished upload
 *              cost storage and are invisible to a plain object listing, so leaving them behind is a leak, not a tidy-up.
 * Nothing about a part is readable: only a completed, scanned object ever reaches `ready`.
 */
import { auditAsync } from "../civic/core";
import { MediaError, retentionPolicy } from "../civic/issues/media";
import { registerJob } from "../civic/jobs";
import { contentDb, contentDbFile } from "./db";
import type { ObjectStore } from "./objectStore";
import { MediaRepo, MultipartRepo, type MediaObjectRow } from "./repo";
import { MAX_PARTS, MIN_PART, S3ObjectStore } from "./s3Store";
import { objectStore, storeKind } from "./storeSelect";
import fs from "node:fs";

export const multipartEnabled = (): boolean => process.env.MEDIA_MULTIPART_UPLOADS === "1";
/** Part addresses live for an hour: a 500 MB video over a slow line needs longer than the 10 minutes of a single-file ticket. */
export const PART_TTL_SECONDS = 3600;
const HOUR = 3_600_000;
const quarantine = (id: string): string => `quarantine/${id}`;
const bad = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): MediaError => new MediaError(status, message, { code, ...extra });

export interface PartTicket { number: number; size: number; url: string }
export interface MultipartTicket { part_size: number; part_count: number; parts: PartTicket[]; expires_at: string }

/** Size of every part but the last, and how many there are. At least the store's part size and 5 MB, and large enough to stay within 10 000 parts. */
export function planParts(size: number, configured: number): { partSize: number; count: number } {
  const partSize = Math.max(MIN_PART, configured, Math.ceil(size / MAX_PARTS));
  return { partSize, count: Math.max(1, Math.ceil(size / partSize)) };
}

/** True when this upload goes in parts: the switch is on, the store is an S3 one that can, and the file is larger than a part. */
export function usesParts(store: ObjectStore, size: number): store is S3ObjectStore {
  return multipartEnabled() && store instanceof S3ObjectStore && size > store.partSize;
}

/** Opens the multipart upload at the bucket, records it against the media row, and signs an address for every part. */
export async function startMultipart(store: S3ObjectStore, id: string, contentType: string, size: number, now: Date): Promise<MultipartTicket> {
  const { partSize, count } = planParts(size, store.partSize);
  const key = quarantine(id);
  const uploadId = await store.createMultipart(key, { "content-type": contentType, ...store.encryptionHeadersFor() });
  const parts: PartTicket[] = [];
  for (let n = 1; n <= count; n++) {
    const bytes = n < count ? partSize : size - partSize * (count - 1);
    parts.push({ number: n, size: bytes, url: store.presignPart(key, uploadId, n, bytes, { expiresInSeconds: PART_TTL_SECONDS, now }).url });
  }
  await new MultipartRepo(await contentDb()).add({ media_id: id, upload_id: uploadId, part_size: partSize, part_count: count, created_at: now.toISOString() });
  return { part_size: partSize, part_count: count, parts, expires_at: new Date(now.getTime() + PART_TTL_SECONDS * 1000).toISOString() };
}

/** The parts a client names: exactly 1..count once each, each with an ETag. */
function readParts(v: unknown, count: number): { number: number; etag: string }[] {
  if (!Array.isArray(v) || v.length !== count) throw bad(400, "parts_invalid", `the upload goes in ${count} parts: send the number and etag of each`, { part_count: count });
  const seen = new Set<number>();
  const out = v.map((p) => {
    const n = (p as { number?: unknown })?.number, etag = (p as { etag?: unknown })?.etag;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > count || seen.has(n) || typeof etag !== "string" || !/^"?[0-9A-Za-z-]{1,128}"?$/.test(etag)) throw bad(400, "parts_invalid", "each part needs its own number (1 to the count) and its etag", { part_count: count });
    seen.add(n);
    return { number: n, etag };
  });
  return out.sort((a, b) => a.number - b.number);
}

/** For an upload that goes in parts, joins them at the bucket; for any other upload does nothing. A refused join leaves the upload open, so the client can send the right list. */
export async function joinParts(store: ObjectStore, row: MediaObjectRow, parts: unknown): Promise<void> {
  const mp = new MultipartRepo(await contentDb());
  const open = await mp.get(row.id);
  if (!open) return;
  if (!(store instanceof S3ObjectStore)) throw bad(409, "not_uploaded", "no file has arrived on the upload URL yet");
  const list = readParts(parts, open.part_count);
  try {
    await store.completeMultipart(quarantine(row.id), open.upload_id, list);
  } catch (e) {
    throw bad(409, "parts_not_joined", "the parts could not be joined: send them again or start a new upload", { cause: (e as { code?: string }).code ?? "error" });
  }
  await mp.remove(row.id);
}

/** The owner throws an unfinished upload away: the parts at the bucket, the quarantine file and the row's right to ever become ready. */
export async function abortUpload(repo: MediaRepo, store: ObjectStore, row: MediaObjectRow, actor: string, now: Date): Promise<void> {
  await abortOpen(store, row.id);
  await store.delete(quarantine(row.id)).catch(() => undefined);
  await repo.abort(row.id, "aborted", now.toISOString());
  await auditAsync(actor, "media.upload_aborted", "media:" + row.id, { purpose: row.purpose });
}

/** Aborts the open multipart upload of a media row, if it has one. A failure throws, so the caller keeps its row and tries again. */
export async function abortOpen(store: ObjectStore, mediaId: string): Promise<boolean> {
  const mp = new MultipartRepo(await contentDb());
  const open = await mp.get(mediaId);
  if (!open) return false;
  if (store instanceof S3ObjectStore) await store.abortMultipart(quarantine(mediaId), open.upload_id);
  await mp.remove(mediaId);
  return true;
}

export interface SweepReport { aborted: number; orphans: number; failed: number }

/** Throws away uploads in parts that nobody finished, and bucket-side uploads that no row knows. */
export async function sweepMultipart(now: Date = new Date(), deps: { repo?: MediaRepo; store?: ObjectStore; hours?: number } = {}): Promise<SweepReport> {
  const db = await contentDb();
  const repo = deps.repo ?? new MediaRepo(db), mp = new MultipartRepo(db);
  const store = deps.store ?? objectStore();
  const cutoff = new Date(now.getTime() - (deps.hours ?? retentionPolicy().unattached_media_hours) * HOUR).toISOString();
  const r: SweepReport = { aborted: 0, orphans: 0, failed: 0 };
  for (const open of await mp.stale(cutoff, 200)) {
    try {
      const row = await repo.get(open.media_id);
      if (store instanceof S3ObjectStore) await store.abortMultipart(quarantine(open.media_id), open.upload_id);
      await mp.remove(open.media_id);
      if (row?.state === "pending") await repo.abort(open.media_id, "expired", now.toISOString());
      r.aborted++;
      await auditAsync("system", "media.upload_aborted", "media:" + open.media_id, { reason: "expired" });
    } catch { r.failed++; }
  }
  if (store instanceof S3ObjectStore) {
    for (const u of await store.listMultipart("quarantine")) {
      if (Date.parse(u.initiatedAt) >= Date.parse(cutoff)) continue;
      const id = u.key.slice("quarantine/".length);
      if (await mp.get(id)) continue; // a known upload that is not yet old enough by its own row
      try { await store.abortMultipart(u.key, u.uploadId); r.orphans++; } catch { r.failed++; }
    }
  }
  if (r.aborted || r.orphans) await auditAsync("system", "media.multipart_sweep", "media_object", { ...r });
  return r;
}

const hasContent = (): boolean => process.env.MEDIA_UPLOADS_ENABLED === "1" || !!process.env.MEDIA_DB_URL || (contentDbFile() !== ":memory:" && fs.existsSync(contentDbFile()));
registerJob({ name: "mediaMultipartSweep", intervalMs: HOUR, run: async (now) => (hasContent() && multipartEnabled() && storeKind() === "s3" ? sweepMultipart(now) : { skipped: true }) });
