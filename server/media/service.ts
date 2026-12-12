/**
 * Two-step uploads and authorised reads (S-258, docs/backend/MEDIA_STORAGE.md sections 5 and 6, docs/backend/openapi.yaml).
 *
 *   1. createUpload    check who, purpose, type, size; a `pending` row; a short-lived upload URL bound to size and type
 *   2. receiveUpload   (local store only; an S3 store receives the file itself) the URL is spent once; private files are encrypted on arrival
 *   3. completeUpload  size and hash against the declaration, type from the content, scan, metadata removal, encryption, then `ready`
 *
 * Nothing is readable before `ready`, not even by the uploader. The scan runs inside completeUpload (no worker queue yet).
 */
import crypto from "node:crypto";
import path from "node:path";
import { auditAsync, getKeys } from "../civic/core";
import { linkPersonAsync, mediaOwnerPseudonym } from "../civic/core/pseudonyms";
import { rateAllowAsync } from "../civic/identity/service";
import { decryptMedia, encryptMedia, getMediaScanner, MediaError, mediaPerDay, type ScanVerdict } from "../civic/issues/media";
import type { Db } from "../data";
import { contentDb } from "./db";
import { publicUrl } from "./delivery";
import { LocalObjectStore, type ObjectStore, type SignedRequest } from "./objectStore";
import { s3StoreFromEnv } from "./s3Store";
import { capFor, cleanContent, contentMatches, extFor, isPurpose, RULES, type Purpose } from "./purposes";
import { MediaRepo, type MediaObjectRow, type MediaVariantRow } from "./repo";
import { scanContent } from "./scan";
import { getThumbnailer, thumbnailEdge } from "../civic/media/thumbnails";

export const UPLOAD_TTL_SECONDS = 600;
const DAY = 86_400_000;
const ID = /^[0-9a-f]{32}$/;
export const isMediaId = (v: string): boolean => ID.test(v);

export const uploadsEnabled = (): boolean => process.env.MEDIA_UPLOADS_ENABLED === "1";
export const uploadsPerDay = (): number => Number(process.env.MEDIA_UPLOADS_PER_DAY || mediaPerDay());
/** The local store takes a file in one request and holds it in memory; larger files need the multipart upload of an S3 store (not built). */
export const localMaxBytes = (): number => Number(process.env.MEDIA_LOCAL_MAX_BYTES || 64 * 1024 * 1024);
export const storeDir = (): string => path.resolve(process.env.MEDIA_STORE_DIR || path.join("data", "media-store"));

let configured: ObjectStore | null = null;
/** The store MEDIA_S3_BUCKET selects (S-258), built once; null when it is not set. Used by the server AND by the command-line tools (media:migrate, media:backup), so none of them can fall back to the local folder while a bucket is configured. */
let fromEnv: { key: string; store: ObjectStore | null } | null = null;
function envStore(): ObjectStore | null {
  const key = [process.env.MEDIA_S3_BUCKET, process.env.MEDIA_S3_ACCESS_KEY, process.env.MEDIA_S3_SECRET, process.env.MEDIA_S3_ENDPOINT, process.env.MEDIA_S3_REGION, process.env.MEDIA_S3_TIMEOUT_MS].join("\u0000");
  if (!fromEnv || fromEnv.key !== key) fromEnv = { key, store: s3StoreFromEnv() }; // throws, naming variables only, when the settings are incomplete
  return fromEnv.store;
}
export function objectStore(): ObjectStore {
  return configured ?? envStore() ?? new LocalObjectStore(storeDir(), getKeys().hmac("media-url", "v1"));
}
/** Which kind of store is in use, without touching any key (it is asked at startup, before keys are ready). */
export const storeKind = (): ObjectStore['kind'] => configured?.kind ?? envStore()?.kind ?? 'local';
/** Install another adapter (a test double), or null to go back to the environment's choice (the S3-compatible store, else the local folder). */
export function setObjectStore(s: ObjectStore | null): void { configured = s; }

const repo = async (db?: Db): Promise<MediaRepo> => new MediaRepo(db ?? (await contentDb()));
const bad = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): MediaError => new MediaError(status, message, { code, ...extra });
const notFound = () => bad(404, "not_found", "no such media");
const sha256 = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
export const quarantineKey = (id: string): string => `quarantine/${id}`;
export const owns = (row: { id: string; owner_id: string }, personId: string): boolean => row.owner_id === mediaOwnerPseudonym(row.id, personId);

export interface Actor { id: string; isAdmin: boolean; isReviewer: boolean }
export interface UploadTicket { upload_id: string; method: "PUT"; url: string; headers: Record<string, string>; expires_at: string }

export async function createUpload(actor: Actor, body: Record<string, unknown>, now: Date = new Date()): Promise<UploadTicket> {
  const purpose = body.purpose;
  if (!isPurpose(purpose)) throw bad(400, "invalid_purpose", "unknown purpose");
  const rule = RULES[purpose];
  if (rule.who === "admin" && !actor.isAdmin) throw bad(403, "forbidden", "only an administrator may upload this");
  if (rule.who === "reviewer" && !actor.isReviewer && !actor.isAdmin) throw bad(403, "forbidden", "only a reviewer may upload this");
  const { filename, content_type: type, size_bytes: size, sha256: hash, owner_item: item } = body;
  // The name is checked and then dropped: file names often carry personal details.
  if (typeof filename !== "string" || !filename.trim() || filename.length > 200) throw bad(400, "invalid_filename", "filename of 1 to 200 characters is required");
  if (typeof type !== "string" || !rule.types.includes(type)) {
    if (purpose === "issue_photo" && typeof type === "string" && /^image\/(webp|heic|heif|avif)$/.test(type)) throw bad(400, "convert_on_client", "convert the picture to JPEG on the device before upload", { convert_to: "image/jpeg" });
    throw bad(400, "type_not_allowed", "this type is not accepted for this purpose", { accepted: rule.types });
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) throw bad(400, "invalid_size", "size_bytes must be a positive whole number");
  const cap = capFor(purpose);
  if (size > cap) throw bad(413, "too_large", "the file is larger than allowed for this purpose", { max_bytes: cap });
  const store = objectStore();
  if (store.kind === "local" && size > localMaxBytes()) throw bad(413, "needs_multipart", "files this large need a multipart upload, which this store does not offer", { max_bytes: localMaxBytes() });
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw bad(400, "invalid_sha256", "sha256 must be 64 lowercase hexadecimal characters");
  if (item !== undefined && item !== null) {
    // Tying a member's file to a report or consultation needs the owning record to point at the file, which is not wired yet.
    if (rule.who === "member") throw bad(400, "owner_item_not_supported", "owner_item is not accepted for this purpose yet");
    if (typeof item !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(item)) throw bad(400, "invalid_owner_item", "owner_item is not a valid id");
  }
  if (!(await rateAllowAsync("mobj:" + actor.id, uploadsPerDay(), DAY, now.getTime()))) throw bad(429, "rate_limited", "daily upload limit reached", { limit: uploadsPerDay() });

  const id = crypto.randomBytes(16).toString("hex");
  const signed = await store.presignPut(quarantineKey(id), { size, contentType: type, expiresInSeconds: UPLOAD_TTL_SECONDS, now });
  await (await repo()).insert({ id, owner_id: mediaOwnerPseudonym(id, actor.id), purpose, content_type: type, size_bytes: size, sha256: hash, owner_item: (item as string | undefined) ?? null, created_at: now.toISOString(), upload_expires_at: signed.expiresAt });
  // A member's own files are linked to them (in the identity store) so that account erasure can find them. Published material is not.
  if (rule.who === "member") await linkPersonAsync(actor.id, "media", id, null, now);
  await auditAsync(actor.id, "media.upload_start", "media:" + id, { purpose, bytes: size });
  return { upload_id: id, method: "PUT", url: signed.url, headers: signed.headers, expires_at: signed.expiresAt };
}

/** The file arriving on a local-store upload URL whose signature and expiry the router has checked. */
export async function receiveUpload(signed: SignedRequest, data: Buffer, contentType: string, now: Date = new Date()): Promise<void> {
  const id = signed.key.startsWith("quarantine/") ? signed.key.slice("quarantine/".length) : "";
  const r = await repo();
  const row = isMediaId(id) ? await r.get(id) : undefined;
  if (!row) throw notFound();
  if (contentType !== signed.type) throw bad(400, "type_mismatch", "the content type differs from the one the upload URL was made for");
  if (data.length !== signed.size) throw bad(400, "size_mismatch", "the file size differs from the one the upload URL was made for");
  if (!(await r.claimPut(id, now.toISOString()))) throw bad(409, "upload_url_used", "this upload URL has already been used or has expired");
  try {
    await objectStore().put(signed.key, RULES[row.purpose as Purpose].appEncrypt ? encryptMedia(data, id) : data, { contentType });
  } catch (e) {
    await r.releasePut(id);
    throw e;
  }
}

/** Decrypt a stored private object; unlike the legacy issue files there is no unencrypted form to fall back to. */
export function openSealed(stored: Buffer, id: string): Buffer {
  if (stored.subarray(0, 4).toString("latin1") !== "PPM1") throw new Error("stored object is not encrypted");
  return decryptMedia(stored, id);
}

class Refused extends MediaError {}
const refuse = (code: string, message: string): Refused => new Refused(422, message, { code });

export async function completeUpload(personId: string, id: string, now: Date = new Date()): Promise<{ media_id: string; state: "ready" }> {
  const r = await repo();
  const row = await r.get(id);
  if (!row || !owns(row, personId)) throw notFound();
  if (row.state !== "pending") throw bad(409, "already_completed", "this upload has already been completed", { state: row.state });
  const store = objectStore();
  // An S3-compatible store receives the file itself, so the server learns of it only by finding it in quarantine.
  if (!row.put_at && !(store.kind === "s3" && (await store.head(quarantineKey(id))) && (await r.observePut(id, now.toISOString())))) throw bad(409, "not_uploaded", "no file has arrived on the upload URL yet");
  if (!(await r.claimScan(id))) throw bad(409, "already_completed", "this upload is already being completed");
  const rule = RULES[row.purpose as Purpose];
  try {
    const raw = await store.get(quarantineKey(id));
    if (!raw) throw refuse("missing_file", "the uploaded file is no longer there");
    // The local store encrypts a private file on arrival; with an S3-compatible store the client sends it to the bucket directly, so quarantine holds the plain file (briefly, until the scan).
    const data = rule.appEncrypt && store.kind === "local" ? openSealed(raw, id) : raw;
    if (data.length !== row.size_bytes) throw refuse("size_mismatch", "the file size differs from the declared size");
    if (sha256(data) !== row.sha256) throw refuse("hash_mismatch", "the file differs from the declared sha256");
    if (!contentMatches(data, row.content_type)) throw refuse("type_mismatch", "the content is not of the declared type");
    let verdict: ScanVerdict;
    try { verdict = await scanContent(data, row.content_type); }
    catch { throw bad(503, "scanner_unavailable", "the scanner is unavailable, try again later"); }
    if (!verdict.ok) {
      await auditAsync(personId, "media.scan_rejected", "media:" + id, { scanner: getMediaScanner().name, reason: verdict.reason });
      throw refuse("scan_rejected", "the file was rejected by the safety scan");
    }
    let clean: Buffer;
    try { clean = cleanContent(data, row.content_type); }
    catch (e) { if (e instanceof MediaError) throw refuse("invalid_file", e.message); throw e; }
    const digest = sha256(clean);
    const key = rule.visibility === "public" ? `public/${digest}-${id}.${extFor(row.content_type)}` : `private/${id}`;
    await store.put(key, rule.appEncrypt ? encryptMedia(clean, id) : clean, { contentType: row.content_type });
    const thumb = await makeThumb(store, id, rule, clean, row.content_type);
    const days = rule.retentionDays();
    const retention = days === null ? null : new Date(now.getTime() + days * DAY).toISOString();
    if (!(await r.ready(id, { object_key: key, stored_bytes: clean.length, stored_sha256: digest, completed_at: now.toISOString(), retention_until: retention }))) {
      await store.delete(key);
      if (thumb) await store.delete(thumb.object_key);
      throw bad(409, "deleted", "the upload was removed while it was being processed");
    }
    if (thumb) await r.addVariant(thumb).catch(() => store.delete(thumb.object_key).catch(() => undefined)); // a thumbnail is a convenience
    await store.delete(quarantineKey(id)).catch(() => undefined); // the sweeper removes anything left behind
    await auditAsync(personId, "media.ready", "media:" + id, { purpose: row.purpose, bytes: clean.length, scanner: getMediaScanner().name });
    return { media_id: id, state: "ready" };
  } catch (e) {
    if (e instanceof Refused) {
      await r.reject(id, String(e.extra.code), now.toISOString());
      await store.delete(quarantineKey(id)).catch(() => undefined);
    } else {
      await r.backToPending(id); // not the file's fault: the same upload can be completed again
    }
    throw e;
  }
}

/** A small copy of a cleaned image, stored beside it (variant `thumb`). Any failure means no thumbnail, never a failed upload. */
async function makeThumb(store: ObjectStore, id: string, rule: (typeof RULES)[Purpose], clean: Buffer, mime: string): Promise<MediaVariantRow | null> {
  const maker = getThumbnailer();
  if (!maker || !mime.startsWith("image/")) return null;
  try {
    const t = await maker.make(clean, mime, thumbnailEdge());
    if (!t) return null;
    const digest = sha256(t.data);
    const key = rule.visibility === "public" ? `public/${digest}-${id}.thumb.${extFor(t.contentType)}` : `private/${id}.thumb`;
    await store.put(key, rule.appEncrypt ? encryptMedia(t.data, id + ".thumb") : t.data, { contentType: t.contentType });
    return { media_id: id, variant: "thumb", object_key: key, content_type: t.contentType, width: t.width, height: t.height, size_bytes: t.data.length, sha256: digest };
  } catch { return null; }
}

export interface MediaView { id: string; purpose: string; state: string; content_type: string; size_bytes: number; url: string | null; variants: { variant: string; width: number | null; height: number | null; url: string | null }[]; created_at: string }

export const isPublicRow = (row: MediaObjectRow): boolean => RULES[row.purpose as Purpose].visibility === "public";

export async function describeMedia(actor: Actor, id: string): Promise<MediaView> {
  const r = await repo();
  const row = await r.get(id);
  if (!row) throw notFound();
  const publicReady = isPublicRow(row) && row.state === "ready";
  if (!owns(row, actor.id) && !actor.isAdmin && !publicReady) throw notFound();
  const variants = row.state === "ready" ? await r.variants(id) : [];
  const store = objectStore();
  // Public objects get a cacheable link (S-261); where the store cannot make one the authorised content route stands in.
  const link = async (key: string | null, type: string): Promise<string | null> => (publicReady && key ? ((await publicUrl(store, key, type)) ?? `/api/v1/civic/media/${id}/content`) : null);
  return {
    id, purpose: row.purpose, state: row.state, content_type: row.content_type, size_bytes: row.stored_bytes ?? row.size_bytes,
    url: await link(row.object_key, row.content_type),
    variants: await Promise.all(variants.map(async (v) => ({ variant: v.variant, width: v.width, height: v.height, url: await link(v.object_key, v.content_type) }))), created_at: row.created_at,
  };
}

/** The row of something that may be read at all: `ready`, nothing else. */
export async function readableRow(id: string): Promise<MediaObjectRow> {
  const row = await (await repo()).get(id);
  if (!row || row.state !== "ready" || !row.object_key) throw notFound();
  return row;
}

/** A citizen's private file is read by its owner only (moderator and officer access comes with the owning record); a private video also by an administrator. */
export function mayReadPrivate(row: MediaObjectRow, actor: Actor): boolean {
  return owns(row, actor.id) || (actor.isAdmin && RULES[row.purpose as Purpose].who === "admin");
}

export async function readBytes(row: MediaObjectRow): Promise<Buffer> {
  const stored = await objectStore().get(row.object_key!);
  if (!stored) throw notFound();
  return RULES[row.purpose as Purpose].appEncrypt ? openSealed(stored, row.id) : stored;
}

/** Takedown by the owner or an administrator: unreadable at once, the bytes removed by the purge job. */
export async function deleteMedia(actor: Actor, id: string, now: Date = new Date()): Promise<void> {
  const r = await repo();
  const row = await r.get(id);
  if (!row || row.state === "deleted") throw notFound();
  const owner = owns(row, actor.id);
  if (!owner && !actor.isAdmin) throw notFound();
  if (!(await r.softDelete(id, now.toISOString()))) throw notFound();
  await auditAsync(actor.id, owner ? "media.delete" : "media.takedown", "media:" + id, { purpose: row.purpose });
}
