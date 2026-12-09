/**
 * The video processing queue (S-260). The queue is the `transcode_state` of media_library_video (queued, running, ready, failed); one job
 * (`mediaTranscode`, every minute) works it. Everything is OFF by default: with no transcoder configured the job does nothing and a video stays
 * `queued` (its original file plays, as before).
 *
 * Gates, in order, for each video:
 *   1. a transcoder is configured (MEDIA_TRANSCODER), see transcoder.ts;
 *   2. the file is `ready` (scanned, stored);
 *   3. the broadcast item has been APPROVED by a second administrator (status live): unapproved or refused material is not processed.
 * One server at a time: the job is run through `runExclusive` (the lease of server/shared/lease.ts) like every registered job, and each video is
 * claimed with one conditional UPDATE, so two runs can never work the same row.
 *
 * Renditions are stored as `private/<media id>.hls/<label>/index.m3u8` and `.../segNNNNN.ts` plus `private/<media id>.hls/poster.jpg`. Only the playlist
 * of each rendition and the poster get a media_variant row (`hls_360p`, `hls_720p`, `poster`); the segments are found by prefix when the object is purged.
 * The variant row of a playlist counts the bytes of the whole rendition, so the usage report is complete. Nothing here changes who may read what:
 * serving renditions to members (a player change) is not part of S-260.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditAsync } from "../../civic/core";
import { identityDb } from "../../civic/core/asyncBridge";
import { registerJob } from "../../civic/jobs";
import { VideoStore } from "../../data/repos/videocast";
import { contentDb } from "../db";
import { LibraryRepo, MediaRepo, type MediaObjectRow } from "../repo";
import { objectStore, uploadsEnabled } from "../service";
import { PLAYLIST_NAME, POSTER_NAME, RENDITIONS } from "./args";
import { TranscodeFailed, transcoder, type Transcoder } from "./transcoder";

const MIN = 60_000;
export const MAX_ATTEMPTS = 3;
/** A run that has been `running` this long is taken to have died with its server. */
export const STALE_MS = 6 * 60 * MIN;
const BATCH = 5;
const OUTPUT_NAME = /^(?:(?:360p|720p)\/(?:index\.m3u8|seg\d{5}\.ts)|poster\.jpg)$/;

export interface QueueDeps { repo?: MediaRepo; lib?: LibraryRepo; videoApproved?: (videoId: string) => Promise<boolean>; transcoder?: Transcoder | null }
export interface QueueReport { transcoder: string | null; requeued: number; waiting: number; done: number; failed: number; retried: number; notApproved: number }

/** The gate: the broadcast item exists and a second administrator has approved it. */
async function approved(videoId: string): Promise<boolean> {
  const v = await new VideoStore(identityDb()).get(videoId);
  return !!v && v.status === "live";
}

interface Output { name: string; data: Buffer }

async function collect(outDir: string): Promise<Output[]> {
  const out: Output[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), name);
      else if (OUTPUT_NAME.test(name)) out.push({ name, data: await fs.readFile(path.join(dir, e.name)) });
      else throw new TranscodeFailed("the transcoder wrote an unexpected file"); // anything outside the layout is a fault, never stored
    }
  };
  await walk(outDir, "");
  const has = (n: string) => out.some((o) => o.name === n);
  for (const r of RENDITIONS) {
    const list = out.find((o) => o.name === `${r.label}/${PLAYLIST_NAME}`);
    if (!list || !list.data.toString("latin1").startsWith("#EXTM3U")) throw new TranscodeFailed(`no valid ${r.label} playlist was written`);
    if (!out.some((o) => o.name.startsWith(`${r.label}/seg`))) throw new TranscodeFailed(`no ${r.label} segments were written`);
  }
  if (!has(POSTER_NAME)) throw new TranscodeFailed("no poster was written");
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
export const renditionKey = (mediaId: string, name: string): string => `private/${mediaId}.hls/${name}`;

/** Transcode one claimed video and store the result. Throws on any failure; whatever was stored is removed first. */
async function encode(row: MediaObjectRow, t: Transcoder, media: MediaRepo): Promise<number> {
  const store = objectStore();
  const bytes = await store.get(row.object_key!);
  if (!bytes) throw new TranscodeFailed("the original file is missing from the store");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pp-transcode-"));
  const stored: string[] = [];
  try {
    const input = path.join(tmp, "input" + (row.content_type === "video/webm" ? ".webm" : row.content_type === "video/quicktime" ? ".mov" : ".mp4"));
    const outDir = path.join(tmp, "out");
    await fs.mkdir(outDir);
    await fs.writeFile(input, bytes, { mode: 0o600 });
    await t.run(input, outDir);
    const files = await collect(outDir);
    for (const f of files) {
      const key = renditionKey(row.id, f.name);
      await store.put(key, f.data, { contentType: f.name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : f.name.endsWith(".ts") ? "video/mp2t" : "image/jpeg" });
      stored.push(key);
    }
    const now = await media.get(row.id); // taken down while it was being processed: leave nothing behind
    if (!now || now.state !== "ready") throw new TranscodeFailed("the video was removed while it was being processed");
    for (const r of RENDITIONS) {
      const list = files.find((f) => f.name === `${r.label}/${PLAYLIST_NAME}`)!;
      const total = files.filter((f) => f.name.startsWith(r.label + "/")).reduce((n, f) => n + f.data.length, 0);
      await media.addVariant({ media_id: row.id, variant: "hls_" + r.label, object_key: renditionKey(row.id, list.name), content_type: "application/vnd.apple.mpegurl", width: r.width, height: r.height, size_bytes: total, sha256: sha(list.data) });
    }
    const poster = files.find((f) => f.name === POSTER_NAME)!;
    await media.addVariant({ media_id: row.id, variant: "poster", object_key: renditionKey(row.id, POSTER_NAME), content_type: "image/jpeg", width: null, height: null, size_bytes: poster.data.length, sha256: sha(poster.data) });
    return files.length;
  } catch (e) {
    for (const k of stored) await store.delete(k).catch(() => undefined);
    throw e;
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

/** One pass over the queue. Safe to call from several servers (the job lease and the per-row claim). */
export async function runTranscodeQueue(now: Date = new Date(), deps: QueueDeps = {}): Promise<QueueReport> {
  const t = deps.transcoder === undefined ? transcoder() : deps.transcoder;
  const r: QueueReport = { transcoder: t?.name ?? null, requeued: 0, waiting: 0, done: 0, failed: 0, retried: 0, notApproved: 0 };
  if (!t) return r; // off: nothing is touched
  const db = await contentDb();
  const media = deps.repo ?? new MediaRepo(db), lib = deps.lib ?? new LibraryRepo(db), isApproved = deps.videoApproved ?? approved;
  r.requeued = await lib.requeueStale(new Date(now.getTime() - STALE_MS).toISOString(), MAX_ATTEMPTS);
  const waiting = await lib.queued(200);
  r.waiting = waiting.length;
  let started = 0;
  for (const link of waiting) {
    if (started >= BATCH) break;
    if (!(await isApproved(link.video_id))) { r.notApproved++; continue; }
    const row = await media.get(link.media_id);
    if (!row || row.state !== "ready" || !row.object_key) continue;
    if (!(await lib.claimTranscode(link.video_id, now.toISOString()))) continue; // another server took it
    started++;
    try {
      const files = await encode(row, t, media);
      await lib.finishTranscode(link.video_id, { ok: true });
      r.done++;
      await auditAsync("system", "media.transcode", "media:" + row.id, { state: "ready", files, transcoder: t.name, real: t.real });
    } catch (e) {
      const message = e instanceof TranscodeFailed ? e.message : "processing failed";
      await lib.finishTranscode(link.video_id, { ok: false, error: message, maxAttempts: MAX_ATTEMPTS });
      const after = await lib.byVideo(link.video_id);
      if (after?.transcode_state === "failed") r.failed++; else r.retried++;
      await auditAsync("system", "media.transcode", "media:" + row.id, { state: after?.transcode_state ?? "failed", transcoder: t.name, reason: message });
      if (!(e instanceof TranscodeFailed)) console.error("[media] transcode", (e as Error).message);
    }
  }
  return r;
}

registerJob({ name: "mediaTranscode", intervalMs: MIN, run: async (now) => (uploadsEnabled() && transcoder() ? runTranscodeQueue(now) : { skipped: true }) });
