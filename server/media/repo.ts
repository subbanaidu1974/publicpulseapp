/**
 * Media objects and their variants (S-258) on the async data layer, in the CONTENT database (db.ts), never the identity store. The owner is a
 * keyed pseudonym per object, as for issue media. Same SQL on SQLite and MySQL; MySQL can return BIGINT as a string, so numbers are coerced here.
 */
import type { Db } from "../data";

export type ScanState = "pending" | "clean" | "infected" | "failed";
export interface ScanRow { media_id: string; state: ScanState; attempts: number; next_at: string; claimed_at: string | null; last_error: string | null; created_at: string; updated_at: string }
export interface MultipartRow { media_id: string; upload_id: string; part_size: number; part_count: number; created_at: string }

export type MediaState = "pending" | "scanning" | "ready" | "rejected" | "deleted";

export interface MediaObjectRow {
  id: string; owner_id: string; purpose: string; state: MediaState; content_type: string; size_bytes: number; sha256: string; owner_item: string | null;
  object_key: string | null; stored_bytes: number | null; stored_sha256: string | null; reject_reason: string | null;
  created_at: string; upload_expires_at: string; put_at: string | null; completed_at: string | null; retention_until: string | null; deleted_at: string | null;
  source_ref: string | null;
}
/** An object copied in from an existing local file (S-259): already checked, so it starts `ready`. */
export interface MigratedObject {
  id: string; owner_id: string; purpose: string; content_type: string; size_bytes: number; sha256: string; owner_item: string | null; object_key: string;
  created_at: string; completed_at: string; retention_until: string | null; source_ref: string;
}
export interface NewMediaObject { id: string; owner_id: string; purpose: string; content_type: string; size_bytes: number; sha256: string; owner_item: string | null; created_at: string; upload_expires_at: string }
export interface MediaVariantRow { media_id: string; variant: string; object_key: string; content_type: string; width: number | null; height: number | null; size_bytes: number; sha256: string }

/**
 * A tombstone is a migrated copy that was taken down or erased and whose bytes are gone, kept while its owning row exists so that the local file
 * is not served in its place (serve.ts): state `deleted`, a `source_ref`, no `object_key`. There is nothing left to purge in it.
 */
export const isTombstone = (r: MediaObjectRow): boolean => r.state === "deleted" && !!r.source_ref && !r.object_key;
const NOT_TOMBSTONE = "NOT (source_ref IS NOT NULL AND object_key IS NULL)";

/** The owner of an object whose person was erased: no pseudonym ever equals it. */
export const ERASED = "erased";
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const norm = (r: MediaObjectRow): MediaObjectRow => ({ ...r, size_bytes: Number(r.size_bytes), stored_bytes: num(r.stored_bytes) });

export type TranscodeState = "queued" | "running" | "ready" | "failed";
export interface LibraryLink { video_id: string; media_id: string; transcode_state: TranscodeState; transcode_error: string | null; replaces: string | null; created_at: string }
export interface LibraryListRow extends LibraryLink { media_state: MediaState; size_bytes: number; content_type: string }

/** Which broadcast item shows which video object (S-269). */
export class LibraryRepo {
  constructor(private db: Db) {}
  async link(l: { video_id: string; media_id: string; replaces: string | null; created_at: string }): Promise<void> {
    await this.db.run("INSERT INTO media_library_video (video_id, media_id, replaces, created_at) VALUES (?,?,?,?)", [l.video_id, l.media_id, l.replaces, l.created_at]);
  }
  byVideo(videoId: string): Promise<LibraryLink | undefined> { return this.db.get<LibraryLink>("SELECT * FROM media_library_video WHERE video_id = ?", [videoId]); }
  async replacementsOf(videoId: string): Promise<string[]> { return (await this.db.all<{ video_id: string }>("SELECT video_id FROM media_library_video WHERE replaces = ?", [videoId])).map((r) => r.video_id); }
  byMedia(mediaId: string): Promise<LibraryLink | undefined> { return this.db.get<LibraryLink>("SELECT * FROM media_library_video WHERE media_id = ?", [mediaId]); }
  async setTranscode(videoId: string, state: TranscodeState, error: string | null): Promise<boolean> {
    return (await this.db.run("UPDATE media_library_video SET transcode_state = ?, transcode_error = ? WHERE video_id = ?", [state, error, videoId])).changes === 1;
  }
  /** Videos whose file is ready and whose processing has not started, oldest first. */
  async queued(limit: number): Promise<LibraryLink[]> {
    return this.db.all<LibraryLink>(`SELECT l.* FROM media_library_video l JOIN media_object m ON m.id = l.media_id WHERE l.transcode_state = 'queued' AND m.state = 'ready' ORDER BY l.created_at, l.video_id LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`);
  }
  /** Start processing: true for exactly one caller, and only while the video is `queued`. */
  async claimTranscode(videoId: string, now: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_library_video SET transcode_state = 'running', transcode_started_at = ?, transcode_attempts = transcode_attempts + 1, transcode_error = NULL WHERE video_id = ? AND transcode_state = 'queued'", [now, videoId])).changes === 1;
  }
  /** Finish a run that this caller claimed. A failed run goes back to `queued` while attempts remain, otherwise it stays `failed`. */
  async finishTranscode(videoId: string, outcome: { ok: true } | { ok: false; error: string; maxAttempts: number }): Promise<void> {
    if (!("error" in outcome)) { await this.db.run("UPDATE media_library_video SET transcode_state = 'ready', transcode_error = NULL WHERE video_id = ? AND transcode_state = 'running'", [videoId]); return; }
    await this.db.run("UPDATE media_library_video SET transcode_state = CASE WHEN transcode_attempts >= ? THEN 'failed' ELSE 'queued' END, transcode_error = ? WHERE video_id = ? AND transcode_state = 'running'", [outcome.maxAttempts, outcome.error.slice(0, 200), videoId]);
  }
  /** `running` for longer than the cutoff means the process that held it died: back to `queued`, or `failed` when out of attempts. Returns how many. */
  async requeueStale(cutoff: string, maxAttempts: number): Promise<number> {
    return (await this.db.run("UPDATE media_library_video SET transcode_state = CASE WHEN transcode_attempts >= ? THEN 'failed' ELSE 'queued' END, transcode_error = 'the run did not finish' WHERE transcode_state = 'running' AND transcode_started_at < ?", [maxAttempts, cutoff])).changes;
  }
  /** Newest first. `after` is the (created_at, video_id) of the last row of the previous page. */
  async list(limit: number, after: { created_at: string; video_id: string } | null): Promise<LibraryListRow[]> {
    const sel = "SELECT l.*, m.state AS media_state, m.size_bytes AS size_bytes, m.content_type AS content_type FROM media_library_video l JOIN media_object m ON m.id = l.media_id";
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = after
      ? await this.db.all<LibraryListRow>(`${sel} WHERE l.created_at < ? OR (l.created_at = ? AND l.video_id < ?) ORDER BY l.created_at DESC, l.video_id DESC LIMIT ${n}`, [after.created_at, after.created_at, after.video_id])
      : await this.db.all<LibraryListRow>(`${sel} ORDER BY l.created_at DESC, l.video_id DESC LIMIT ${n}`);
    return rows.map((r) => ({ ...r, size_bytes: Number(r.size_bytes) }));
  }
}

export class CaptionRepo {
  constructor(private db: Db) {}
  async langs(videoId: string): Promise<("en" | "te")[]> { return (await this.db.all<{ lang: "en" | "te" }>("SELECT lang FROM media_caption WHERE video_id = ? ORDER BY lang", [videoId])).map((r) => r.lang); }
  async get(videoId: string, lang: string): Promise<string | undefined> { return (await this.db.get<{ vtt: string }>("SELECT vtt FROM media_caption WHERE video_id = ? AND lang = ?", [videoId, lang]))?.vtt; }
  async set(videoId: string, lang: "en" | "te", vtt: string, now: string): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.run("DELETE FROM media_caption WHERE video_id = ? AND lang = ?", [videoId, lang]);
      await tx.run("INSERT INTO media_caption (video_id, lang, vtt, updated_at) VALUES (?,?,?,?)", [videoId, lang, vtt, now]);
    });
  }
  async remove(videoId: string, lang: string): Promise<void> { await this.db.run("DELETE FROM media_caption WHERE video_id = ? AND lang = ?", [videoId, lang]); }
}

export class MediaRepo {
  constructor(private db: Db) {}

  async insert(o: NewMediaObject): Promise<void> {
    await this.db.run("INSERT INTO media_object (id, owner_id, purpose, state, content_type, size_bytes, sha256, owner_item, created_at, upload_expires_at) VALUES (?,?,?, 'pending', ?,?,?,?,?,?)",
      [o.id, o.owner_id, o.purpose, o.content_type, o.size_bytes, o.sha256, o.owner_item, o.created_at, o.upload_expires_at]);
  }
  async insertMigrated(o: MigratedObject): Promise<void> {
    await this.db.run("INSERT INTO media_object (id, owner_id, purpose, state, content_type, size_bytes, sha256, owner_item, object_key, stored_bytes, stored_sha256, created_at, upload_expires_at, put_at, completed_at, retention_until, source_ref) VALUES (?,?,?, 'ready', ?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [o.id, o.owner_id, o.purpose, o.content_type, o.size_bytes, o.sha256, o.owner_item, o.object_key, o.size_bytes, o.sha256, o.created_at, o.created_at, o.created_at, o.completed_at, o.retention_until, o.source_ref]);
  }
  /** The ready, public-purpose object (or variant) that owns this key, with the type to serve it as; undefined when none. */
  async readyByKey(key: string): Promise<{ row: MediaObjectRow; content_type: string } | undefined> {
    const own = await this.db.get<MediaObjectRow>("SELECT * FROM media_object WHERE object_key = ? AND state = 'ready'", [key]);
    if (own) return { row: norm(own), content_type: own.content_type };
    const v = await this.db.get<{ media_id: string; content_type: string }>("SELECT media_id, content_type FROM media_variant WHERE object_key = ?", [key]);
    const parent = v && (await this.get(v.media_id));
    return parent && parent.state === "ready" ? { row: parent, content_type: v!.content_type } : undefined;
  }
  /** Ready objects and their stored bytes per purpose and visibility-independent, plus rows waiting to be purged, for the usage report. */
  async usage(): Promise<{ purpose: string; state: string; objects: number; bytes: number }[]> {
    const rows = await this.db.all<{ purpose: string; state: string; objects: number; bytes: number | null }>("SELECT purpose, state, COUNT(*) AS objects, SUM(stored_bytes) AS bytes FROM media_object GROUP BY purpose, state ORDER BY purpose, state");
    return rows.map((r) => ({ purpose: r.purpose, state: r.state, objects: Number(r.objects), bytes: Number(r.bytes ?? 0) }));
  }
  async variantBytes(): Promise<number> { return Number((await this.db.get<{ b: number | null }>("SELECT SUM(size_bytes) AS b FROM media_variant"))?.b ?? 0); }
  async bySource(ref: string): Promise<MediaObjectRow | undefined> {
    const r = await this.db.get<MediaObjectRow>("SELECT * FROM media_object WHERE source_ref = ?", [ref]);
    return r && norm(r);
  }
  /** Objects copied in by the migration tool, optionally only those of one source prefix such as "issue_media:". */
  async migrated(prefix: string | null): Promise<MediaObjectRow[]> {
    const rows = prefix === null
      ? await this.db.all<MediaObjectRow>("SELECT * FROM media_object WHERE source_ref IS NOT NULL ORDER BY source_ref")
      : await this.db.all<MediaObjectRow>("SELECT * FROM media_object WHERE source_ref >= ? AND source_ref < ? ORDER BY source_ref", [prefix, prefix + "\x7f"]); // a range, not LIKE: "_" is a wildcard there
    return rows.map(norm);
  }
  async get(id: string): Promise<MediaObjectRow | undefined> {
    const r = await this.db.get<MediaObjectRow>("SELECT * FROM media_object WHERE id = ?", [id]);
    return r && norm(r);
  }

  /** Spend the upload URL: true for exactly one caller, only while the row waits for its file and the ticket has not expired. */
  async claimPut(id: string, now: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET put_at = ? WHERE id = ? AND state = 'pending' AND put_at IS NULL AND upload_expires_at > ?", [now, id, now])).changes === 1;
  }
  /** The bytes could not be written, so the ticket is not spent. */
  async releasePut(id: string): Promise<void> { await this.db.run("UPDATE media_object SET put_at = NULL WHERE id = ? AND state = 'pending'", [id]); }

  /** An S3-compatible store took the file straight from the client: note that it arrived. True for exactly one caller. */
  async observePut(id: string, now: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET put_at = ? WHERE id = ? AND state = 'pending' AND put_at IS NULL", [now, id])).changes === 1;
  }

  async claimScan(id: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET state = 'scanning' WHERE id = ? AND state = 'pending' AND put_at IS NOT NULL", [id])).changes === 1;
  }
  async backToPending(id: string): Promise<void> { await this.db.run("UPDATE media_object SET state = 'pending' WHERE id = ? AND state = 'scanning'", [id]); }
  async reject(id: string, reason: string, now: string): Promise<void> {
    await this.db.run("UPDATE media_object SET state = 'rejected', reject_reason = ?, completed_at = ? WHERE id = ? AND state = 'scanning'", [reason, now, id]);
  }
  /** The owner (or the sweeper) gave up on an upload that was still waiting for its file. */
  async abort(id: string, reason: string, now: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET state = 'rejected', reject_reason = ?, completed_at = ? WHERE id = ? AND state = 'pending'", [reason, now, id])).changes === 1;
  }
  /** False when the row left 'scanning' meanwhile (deleted by a takedown): the caller then removes the file it just wrote. */
  async ready(id: string, r: { object_key: string; stored_bytes: number; stored_sha256: string; completed_at: string; retention_until: string | null }): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET state = 'ready', object_key = ?, stored_bytes = ?, stored_sha256 = ?, completed_at = ?, retention_until = ? WHERE id = ? AND state = 'scanning'",
      [r.object_key, r.stored_bytes, r.stored_sha256, r.completed_at, r.retention_until, id])).changes === 1;
  }
  /** Unreadable from this moment; the bytes are removed later by the purge. */
  async softDelete(id: string, now: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_object SET state = 'deleted', deleted_at = ? WHERE id = ? AND state <> 'deleted'", [now, id])).changes === 1;
  }

  /** Account erasure: every object owned by one of these pseudonyms loses its owner and becomes unreadable (soft-deleted). Idempotent; returns rows changed. */
  async eraseOwners(owners: string[], now: string): Promise<number> {
    let n = 0;
    for (let i = 0; i < owners.length; i += 500) {
      const c = owners.slice(i, i + 500);
      n += (await this.db.run(`UPDATE media_object SET owner_id = '${ERASED}', state = 'deleted', deleted_at = COALESCE(deleted_at, ?) WHERE owner_id IN (${c.map(() => "?").join(",")})`, [now, ...c])).changes;
    }
    return n;
  }
  /** Objects whose owner was erased and whose bytes have not been removed yet. */
  async erased(limit: number): Promise<MediaObjectRow[]> {
    return (await this.db.all<MediaObjectRow>(`SELECT * FROM media_object WHERE owner_id = '${ERASED}' AND ${NOT_TOMBSTONE} ORDER BY deleted_at LIMIT ${Math.floor(limit)}`)).map(norm);
  }
  /** Ready objects whose retention date has passed. */
  async expiredReady(now: string, limit: number): Promise<MediaObjectRow[]> {
    return (await this.db.all<MediaObjectRow>(`SELECT * FROM media_object WHERE state = 'ready' AND retention_until IS NOT NULL AND retention_until <= ? ORDER BY retention_until LIMIT ${Math.floor(limit)}`, [now])).map(norm);
  }
  /** Uploads that never became ready (waiting, stuck while scanning, or rejected) and are older than the cutoff. */
  async unattached(cutoff: string, limit: number): Promise<MediaObjectRow[]> {
    return (await this.db.all<MediaObjectRow>(`SELECT * FROM media_object WHERE state IN ('pending','scanning','rejected') AND created_at < ? ORDER BY created_at LIMIT ${Math.floor(limit)}`, [cutoff])).map(norm);
  }
  /** Soft-deleted rows, oldest first (the caller applies the recovery window of each purpose). */
  async deleted(limit: number): Promise<MediaObjectRow[]> {
    return (await this.db.all<MediaObjectRow>(`SELECT * FROM media_object WHERE state = 'deleted' AND ${NOT_TOMBSTONE} ORDER BY deleted_at LIMIT ${Math.floor(limit)}`)).map(norm);
  }
  /** The bytes are gone but the row stays (isTombstone): the variants go, and nothing points at an object any more. */
  async tombstone(id: string): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.run("DELETE FROM media_variant WHERE media_id = ?", [id]);
      await tx.run("UPDATE media_object SET object_key = NULL, stored_bytes = NULL, stored_sha256 = NULL WHERE id = ? AND state = 'deleted' AND source_ref IS NOT NULL", [id]);
    });
  }
  /** The row and its variants go together. */
  async hardDelete(id: string): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.run("DELETE FROM media_variant WHERE media_id = ?", [id]);
      await tx.run("DELETE FROM media_library_video WHERE media_id = ?", [id]);
      await tx.run("DELETE FROM media_scan WHERE media_id = ?", [id]);
      await tx.run("DELETE FROM media_multipart WHERE media_id = ?", [id]);
      await tx.run("DELETE FROM media_object WHERE id = ?", [id]);
    });
  }
  async keyKnown(key: string): Promise<boolean> {
    return !!(await this.db.get("SELECT 1 AS x FROM media_object WHERE object_key = ?", [key])) || !!(await this.db.get("SELECT 1 AS x FROM media_variant WHERE object_key = ?", [key]));
  }
  async count(): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM media_object"))!.c); }

  async addVariant(v: MediaVariantRow): Promise<void> {
    await this.db.upsert("media_variant", { ...v }, ["media_id", "variant"]);
  }
  async variants(mediaId: string): Promise<MediaVariantRow[]> {
    return (await this.db.all<MediaVariantRow>("SELECT * FROM media_variant WHERE media_id = ? ORDER BY variant", [mediaId]))
      .map((v) => ({ ...v, width: num(v.width), height: num(v.height), size_bytes: Number(v.size_bytes) }));
  }
}

/** The scan queue (S-306): one row per upload that is waiting for, or has had, its scan. A row's state is the scan's, not the file's: only `clean` ever leads to `ready`. */
export class ScanQueueRepo {
  constructor(private db: Db) {}
  private norm(r: ScanRow): ScanRow { return { ...r, attempts: Number(r.attempts) }; }
  async enqueue(mediaId: string, now: string): Promise<void> {
    await this.db.upsert("media_scan", { media_id: mediaId, state: "pending", attempts: 0, next_at: now, claimed_at: null, last_error: null, created_at: now, updated_at: now }, ["media_id"]);
  }
  async get(mediaId: string): Promise<ScanRow | undefined> {
    const r = await this.db.get<ScanRow>("SELECT * FROM media_scan WHERE media_id = ?", [mediaId]);
    return r && this.norm(r);
  }
  /** Pending rows whose time has come, oldest first. A row claimed less than `staleBefore` ago is being worked on and is left alone. */
  async due(now: string, staleBefore: string, limit: number): Promise<ScanRow[]> {
    return (await this.db.all<ScanRow>(`SELECT * FROM media_scan WHERE state = 'pending' AND next_at <= ? AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY next_at, media_id LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`, [now, staleBefore])).map((r) => this.norm(r));
  }
  /** One conditional UPDATE, so two runs can never scan the same file. */
  async claim(mediaId: string, now: string, staleBefore: string): Promise<boolean> {
    return (await this.db.run("UPDATE media_scan SET claimed_at = ?, attempts = attempts + 1, updated_at = ? WHERE media_id = ? AND state = 'pending' AND (claimed_at IS NULL OR claimed_at < ?)", [now, now, mediaId, staleBefore])).changes === 1;
  }
  async finish(mediaId: string, state: "clean" | "infected" | "failed", now: string, error: string | null = null): Promise<void> {
    await this.db.run("UPDATE media_scan SET state = ?, claimed_at = NULL, last_error = ?, updated_at = ? WHERE media_id = ? AND state = 'pending'", [state, error, now, mediaId]);
  }
  /** Try again later: the scan could not be done (scanner down), which is not a verdict on the file. */
  async retryAt(mediaId: string, at: string, now: string, error: string): Promise<void> {
    await this.db.run("UPDATE media_scan SET claimed_at = NULL, next_at = ?, last_error = ?, updated_at = ? WHERE media_id = ? AND state = 'pending'", [at, error.slice(0, 60), now, mediaId]);
  }
  async counts(): Promise<Record<ScanState, number>> {
    const out: Record<ScanState, number> = { pending: 0, clean: 0, infected: 0, failed: 0 };
    for (const r of await this.db.all<{ state: ScanState; n: number }>("SELECT state, COUNT(*) AS n FROM media_scan GROUP BY state")) out[r.state] = Number(r.n);
    return out;
  }
}

/** The open multipart uploads (S-306): which S3 upload id belongs to which media row. The id is never given to anyone but the owner's own upload tickets. */
export class MultipartRepo {
  constructor(private db: Db) {}
  async add(r: MultipartRow): Promise<void> { await this.db.upsert("media_multipart", { ...r }, ["media_id"]); }
  async get(mediaId: string): Promise<MultipartRow | undefined> {
    const r = await this.db.get<MultipartRow>("SELECT * FROM media_multipart WHERE media_id = ?", [mediaId]);
    return r && { ...r, part_size: Number(r.part_size), part_count: Number(r.part_count) };
  }
  async remove(mediaId: string): Promise<void> { await this.db.run("DELETE FROM media_multipart WHERE media_id = ?", [mediaId]); }
  /** Open uploads whose media row is older than the cutoff and still not complete (any state but a finished scan). */
  async stale(cutoff: string, limit: number): Promise<MultipartRow[]> {
    return (await this.db.all<MultipartRow>(`SELECT * FROM media_multipart WHERE created_at < ? ORDER BY created_at LIMIT ${Math.max(1, Math.min(500, Math.floor(limit)))}`, [cutoff])).map((r) => ({ ...r, part_size: Number(r.part_size), part_count: Number(r.part_count) }));
  }
}
