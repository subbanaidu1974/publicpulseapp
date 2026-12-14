/**
 * Admin media API v2 (S-269, docs/backend/openapi.yaml): library videos that are files held by the media store.
 *
 * A library video is a broadcast item (server/civic/videocast) whose file is a `video` media object. Everything that decides what members see
 * stays where it already is: the item starts `pending`, a DIFFERENT admin approves it with the existing POST /videocast/admin/:id/approve, a
 * recall or silence window works as for any item. This module adds the file side: register a ready upload as an item, list, take down, replace,
 * and the processing state. Changes need a second factor (as other admin changes that cannot be undone quietly) and are audited.
 */
import { auditAsync } from "../civic/core";
import { identityDb } from "../civic/core/asyncBridge";
import { createVideo, recallVideo, rejectVideo, videoServing, Bad } from "../civic/videocast";
import { VideoStore, type VideoRow } from "../data/repos/videocast";
import { MediaError } from "../civic/issues/media";
import { contentDb } from "./db";
import { purgeMediaNow } from "./purge";
import { RENDITIONS } from "./transcode/args";
import { transcoder } from "./transcode/transcoder";
import { LibraryRepo, MediaRepo, type LibraryLink, type MediaObjectRow } from "./repo";
import { deleteMedia, isMediaId, objectStore, type Actor } from "./service";
import { videoSeconds } from "./videoProbe";
import { videoMaxSeconds } from "./videoServe";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isVideoId = (v: string): boolean => UUID.test(v);

const err = (status: number, code: string, message: string): MediaError => new MediaError(status, message, { code });
const repos = async () => { const db = await contentDb(); return { media: new MediaRepo(db), lib: new LibraryRepo(db) }; };
const videos = () => new VideoStore(identityDb());
/** The address members use for the file. It is the authorised content route of this server, which lets signed-in members read a LIVE library video. */
export const contentPath = (mediaId: string): string => `/api/v1/civic/media/${mediaId}/content`;

async function readyVideoObject(mediaId: unknown): Promise<MediaObjectRow> {
  if (typeof mediaId !== "string" || !isMediaId(mediaId)) throw err(400, "invalid_media_id", "media_id must be the id of an uploaded video");
  const { media, lib } = await repos();
  const row = await media.get(mediaId);
  if (!row) throw err(404, "not_found", "no such media");
  if (row.purpose !== "video") throw err(400, "not_a_video", "only an object uploaded with the purpose video can be a library video");
  if (row.state !== "ready") throw err(409, "not_ready", "the upload is not ready yet");
  if (await lib.byMedia(mediaId)) throw err(409, "already_registered", "this file is already a library video");
  return row;
}

async function checkLength(file: MediaObjectRow): Promise<void> {
  const data = await objectStore().get(file.object_key!);
  if (!data) throw err(409, "not_ready", "the file is not in the store");
  const max = videoMaxSeconds(), seconds = videoSeconds(data, file.content_type);
  if (seconds === null) throw err(422, "length_unknown", `the file does not say how long it is; save it again as an MP4 of at most ${max} seconds`);
  if (seconds > max) throw err(422, "video_too_long", `the video is ${Math.ceil(seconds)} seconds long; the limit is ${max}`);
}

const TEXT_FIELDS = ["title_en", "title_te", "note_en", "note_te", "credit", "transcript", "publish_at", "confirm_neutral", "confirm_rights"] as const;

/** Make a ready upload a broadcast item waiting for a second admin's approval. The text rules and the pending limit are the broadcast ones. */
export async function registerLibraryVideo(adminId: string, body: Record<string, unknown>, now: Date = new Date(), replaces: string | null = null, overCap = false): Promise<{ video_id: string; media_id: string; status: string }> {
  const file = await readyVideoObject(body.media_id);
  if (videoServing()) await checkLength(file); // S-260: the length limit
  const text: Record<string, unknown> = { library: true };
  for (const k of TEXT_FIELDS) if (body[k] !== undefined) text[k] = body[k];
  const v = await createVideo(adminId, text, now, { url: contentPath(file.id), kind: "video", replacement: overCap });
  const { lib } = await repos();
  try { await lib.link({ video_id: v.id, media_id: file.id, replaces, created_at: now.toISOString() }); }
  catch (e) {
    await rejectVideo(adminId, v.id, now).catch(() => undefined); // somebody registered the same file at the same moment: leave nothing pending
    if ((e as { kind?: string }).kind === "unique") throw err(409, "already_registered", "this file is already a library video");
    throw e;
  }
  await auditAsync(adminId, "media.library.register", "vcast:" + v.id, { media: file.id, bytes: file.stored_bytes ?? file.size_bytes, ...(replaces ? { replaces } : {}) });
  return { video_id: v.id, media_id: file.id, status: v.status };
}

const holdsPlace = (v: VideoRow | undefined): boolean => !!v && v.library === 1 && (v.status === "pending" || v.status === "live");
/** A replacement does not count against the library cap (S-233): the old item holds a place and no other replacement of it does already. */
async function mayExceedCap(old: VideoRow): Promise<boolean> {
  if (!holdsPlace(old)) return false;
  for (const id of await (await repos()).lib.replacementsOf(old.id)) if (holdsPlace(await videos().get(id))) return false;
  return true;
}

/**
 * A replacement is a NEW item: the new file needs its own approval by a different admin, so a file cannot be swapped under an approved item.
 * The old item stays exactly as it is until someone takes it down.
 */
export async function replaceLibraryVideo(adminId: string, videoId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<{ video_id: string; media_id: string; status: string; replaces: string }> {
  const { lib } = await repos();
  if (!(await lib.byVideo(videoId))) throw err(404, "not_found", "no such library video");
  const old = await videos().get(videoId);
  if (!old) throw err(404, "not_found", "no such library video");
  const carried: Record<string, unknown> = { title_en: old.title_en, title_te: old.title_te, note_en: old.note_en, note_te: old.note_te, credit: old.credit, transcript: old.transcript };
  const text: Record<string, unknown> = { media_id: body.media_id, ...Object.fromEntries(Object.entries(carried).filter(([, v]) => v !== null)) };
  for (const k of TEXT_FIELDS) if (body[k] !== undefined) text[k] = body[k]; // anything sent overrides the carried text; the two confirmations always come from the request
  const r = await registerLibraryVideo(adminId, text, now, videoId, await mayExceedCap(old));
  return { ...r, replaces: videoId };
}

/** Take an item down: recall it (or refuse it while it waits), make its file unreadable at once, and optionally purge the bytes now instead of after the recovery window. */
export async function takedownLibraryVideo(admin: Actor, videoId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<{ video_id: string; media_id: string; purged: boolean }> {
  const { lib } = await repos();
  const link = await lib.byVideo(videoId);
  const v = link && (await videos().get(videoId));
  if (!link || !v) throw err(404, "not_found", "no such library video");
  if (v.status === "live") await recallVideo(admin.id, videoId, body.note, now);
  else if (v.status === "pending") await rejectVideo(admin.id, videoId, now);
  await deleteMedia(admin, link.media_id, now).catch((e) => { if (!(e instanceof MediaError && e.status === 404)) throw e; });
  const purged = body.purge_now === true ? await purgeMediaNow(link.media_id, admin.id) : false;
  await auditAsync(admin.id, "media.library.takedown", "vcast:" + videoId, { media: link.media_id, purged });
  return { video_id: videoId, media_id: link.media_id, purged };
}

export interface LibraryItem {
  video_id: string; media_id: string; title_en: string; title_te: string | null; status: string; media_state: string; content_type: string; size_bytes: number;
  transcode_state: string; transcode_error: string | null; replaces: string | null; mine: boolean; created_at: string;
}
const statusOf = (r: VideoRow, now: string): string => (r.status === "live" && r.live_at && r.live_at > now ? "scheduled" : r.status);

export async function listLibraryVideos(adminId: string, limit: number, cursor: string | null, now: Date = new Date()): Promise<{ items: LibraryItem[]; next_cursor: string | null }> {
  let after: { created_at: string; video_id: string } | null = null;
  if (cursor) {
    const [created_at, video_id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (!created_at || !video_id || !UUID.test(video_id) || Number.isNaN(Date.parse(created_at))) throw err(400, "invalid_cursor", "the cursor is not one this API gave");
    after = { created_at, video_id };
  }
  const { lib } = await repos();
  const rows = await lib.list(limit + 1, after);
  const page = rows.slice(0, limit);
  const items: LibraryItem[] = [];
  for (const r of page) {
    const v = await videos().get(r.video_id);
    if (!v) continue; // the broadcast item is gone; nothing to show
    items.push({
      video_id: r.video_id, media_id: r.media_id, title_en: v.title_en, title_te: v.title_te, status: statusOf(v, now.toISOString()), media_state: r.media_state, content_type: r.content_type, size_bytes: r.size_bytes,
      transcode_state: r.transcode_state, transcode_error: r.transcode_error, replaces: r.replaces, mine: v.created_by === adminId, created_at: r.created_at,
    });
  }
  const last = page[page.length - 1];
  return { items, next_cursor: rows.length > limit && last ? Buffer.from(`${last.created_at}|${last.video_id}`).toString("base64url") : null };
}

export interface RenditionView { label: string; bitrate_kbps: number; width: number; height: number; size_bytes: number }
/**
 * Processing state of the file (S-260). With no transcoder configured (the default) the state stays `queued`, `renditions` is empty and the original
 * file plays; `transcoder` then says "not_configured". Otherwise it names the transcoder and says whether it really encodes (`transcoder_real`).
 */
export async function transcodeState(videoId: string): Promise<{ video_id: string; media_id: string; transcode_state: string; transcode_error: string | null; renditions: RenditionView[]; poster: boolean; transcoder: string; transcoder_real: boolean; original_playable: boolean }> {
  const { media, lib } = await repos();
  const link: LibraryLink | undefined = await lib.byVideo(videoId);
  if (!link) throw err(404, "not_found", "no such library video");
  const file = await media.get(link.media_id);
  const t = transcoder();
  const variants = file?.state === "ready" ? await media.variants(link.media_id) : [];
  const renditions = RENDITIONS.flatMap((p) => { const v = variants.find((x) => x.variant === "hls_" + p.label); return v ? [{ label: p.label, bitrate_kbps: p.videoKbps + p.audioKbps, width: p.width, height: p.height, size_bytes: v.size_bytes }] : []; });
  return { video_id: videoId, media_id: link.media_id, transcode_state: link.transcode_state, transcode_error: link.transcode_error, renditions, poster: variants.some((x) => x.variant === "poster"), transcoder: t?.name ?? "not_configured", transcoder_real: t?.real ?? false, original_playable: file?.state === "ready" };
}

/** True while a library item that is waiting or live points at this file: deleting the file alone would leave it with nothing to play. */
export async function inUseByLibrary(row: MediaObjectRow): Promise<boolean> {
  if (row.purpose !== "video") return false;
  const link = await (await repos()).lib.byMedia(row.id);
  const v = link && (await videos().get(link.video_id));
  return !!v && (v.status === "live" || v.status === "pending");
}

/** A signed-in member may play the file of a library video that is live. Nothing else about private objects changes. */
export async function memberMayPlay(row: MediaObjectRow, now: Date = new Date()): Promise<boolean> {
  if (row.purpose !== "video") return false;
  const { lib } = await repos();
  const link = await lib.byMedia(row.id);
  const v = link && (await videos().get(link.video_id));
  return !!v && v.status === "live" && !!v.live_at && v.live_at <= now.toISOString();
}

export { Bad };
