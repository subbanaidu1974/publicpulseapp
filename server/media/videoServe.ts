/**
 * Video for members (S-260), OFF unless MEDIA_VIDEO_SERVING=1. Three things:
 *
 *   captions  one WebVTT file per language (en, te) for any broadcast item, linked file or stored one. Set while the item waits for approval, so the
 *             second administrator approves what members will read; the broadcast text rules apply.
 *   serving   a player cannot send the session header, so members get signed addresses, `/media/play/<expiry-signature>/<videoId>/...`, valid one to
 *             two hours and for that item only. Every request checks that the item is still live, so a recall or takedown stops it at once. The token
 *             is in the path because a playlist's relative addresses keep the path and lose a query string.
 *   limits    MEDIA_VIDEO_MAX_SECONDS (default 180) on registering an upload, read from the file (videoProbe.ts). Size: MEDIA_MAX_BYTES_VIDEO.
 *
 * Renditions come from the queue (transcode/queue.ts). Only the FAKE transcoder has ever run: nothing here has played a real encode.
 */
import crypto from "node:crypto";
import express, { Router, type Request, type RequestHandler, type Response } from "express";
import { auditAsync, getKeys, requireRole } from "../civic/core";
import { identityDb } from "../civic/core/asyncBridge";
import { asksPartyPreference, asksSecret, hasLink } from "../civic/broadcast";
import { requireMfa } from "../civic/admin/routes";
import { MediaError } from "../civic/issues/media";
import { Bad, setApprovalCheck, setMemberItemDecorator, videoServing, type MemberItem } from "../civic/videocast";
import { VideoStore } from "../data/repos/videocast";
import { contentDb } from "./db";
import { CaptionRepo, LibraryRepo, MediaRepo } from "./repo";
import { hasContent } from "./purge";
import { objectStore } from "./storeSelect";
import { bufferObject, storedObject, type RangedObject, type SendOptions } from "./range";
import { PLAYLIST_NAME, POSTER_NAME, RENDITIONS } from "./transcode/args";
import { renditionKey } from "./transcode/queue";

export const CAPTION_LANGS = ["en", "te"] as const;
export type CaptionLang = (typeof CAPTION_LANGS)[number];
export const CAPTION_MAX_BYTES = 60_000; // a few minutes of speech is a few kilobytes
const HOUR = 3_600_000;
const BASE = "/api/v1/civic/media/play";

export function videoMaxSeconds(): number {
  const n = Number(process.env.MEDIA_VIDEO_MAX_SECONDS);
  return Number.isInteger(n) && n > 0 ? n : 180;
}

const sign = (videoId: string, exp: number): string => getKeys().hmac("media-play", `${videoId}|${exp}`);
export function playToken(videoId: string, now: Date = new Date()): string {
  const exp = Math.floor(now.getTime() / HOUR) * HOUR + 2 * HOUR; // the same address for everyone within the hour, so a player is not restarted
  return `${exp}-${sign(videoId, exp)}`;
}
export function tokenOk(token: string, videoId: string, now: Date = new Date()): boolean {
  const m = /^(\d{13})-([0-9a-f]{64})$/.exec(token);
  if (!m || Number(m[1]) <= now.getTime()) return false;
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(videoId, Number(m[1]))));
}

/** One hash over every caption of an item, or "" when it has none. What an approver read is compared with this at approval. */
export async function captionsHash(videoId: string): Promise<{ captions: Record<string, string>; hash: string }> {
  const repo = new CaptionRepo(await contentDb());
  const captions: Record<string, string> = {};
  for (const l of await repo.langs(videoId)) captions[l] = (await repo.get(videoId, l))!;
  const all = Object.entries(captions);
  return { captions, hash: all.length ? crypto.createHash("sha256").update(JSON.stringify(all)).digest("hex") : "" };
}

/** Captions exist only if serving was on at some time, so a server that never had a content database is not made to open one. */
async function captionsUnchanged(videoId: string, read: string): Promise<void> {
  if (!videoServing() && !hasContent()) return;
  if ((await captionsHash(videoId)).hash !== read) throw new Bad("captions_changed", "the captions are not the ones you read; read them again, then approve");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: " ", lrm: "", rlm: "" };
/** What a viewer reads: cue tags out, character references resolved, compatibility forms (full width letters and the like) folded. */
const shown = (s: string): string => s.replace(/<[^>]*>/g, "")
  .replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-z]+));/g, (m, d, h, n) => (n ? ENTITIES[n] ?? m : String.fromCodePoint(Math.min(0x10ffff, parseInt(d ?? h, d ? 10 : 16)))))
  .normalize("NFKC");

/** The caption text that will be kept, or the reason it is refused. */
export function checkCaptions(raw: unknown): string {
  const bad = (m: string): never => { throw new MediaError(400, m, { code: "bad_captions" }); };
  if (typeof raw !== "string") return bad("send the WebVTT text as vtt");
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n").normalize("NFC");
  if (Buffer.byteLength(text) > CAPTION_MAX_BYTES) return bad(`captions may be at most ${CAPTION_MAX_BYTES} bytes`);
  if (!/^WEBVTT([ \t\n]|$)/.test(text) || text.includes("\0")) return bad("this is not a WebVTT file");
  const [header, ...rest] = text.split(/\n{2,}/);
  if (header.includes("-->")) return bad("leave a blank line after WEBVTT: a caption in the first block is not accepted");
  const blocks = rest.map((b) => b.split("\n")).filter((b) => b.some((l) => l));
  let cues = 0;
  for (const lines of blocks) {
    if (/^(STYLE|REGION)\b/.test(lines[0])) return bad("style and region blocks are not accepted");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at >= 0) cues++;
    else if (!/^NOTE\b/.test(lines[0])) return bad("every block needs a time line");
    const read = shown(lines.filter((_, i) => i !== at).join(" "));
    // twice: as written, and without invisible joiners that could split a word the rules look for
    if ([read, read.replace(/\p{Cf}/gu, "")].some((words) => hasLink(words) || asksSecret(words) || asksPartyPreference(words))) return bad("captions must not hold a link, ask for a code or ID number, or ask people to choose a party or candidate");
  }
  if (!cues) return bad("there are no captions in this file");
  return text;
}

const liveNow = async (videoId: string): Promise<boolean> => {
  const v = await new VideoStore(identityDb()).get(videoId);
  return !!v && v.status === "live" && !!v.live_at && v.live_at <= new Date().toISOString();
};

/** Adds captions and signed addresses to what members are listed. A content database that cannot be read leaves the items as they were. */
export async function decorate(items: MemberItem[]): Promise<MemberItem[]> {
  if (!videoServing() || !items.length) return items;
  try {
    const db = await contentDb();
    const captions = new CaptionRepo(db), lib = new LibraryRepo(db), media = new MediaRepo(db);
    return await Promise.all(items.map(async (item) => {
      const at = `${BASE}/${playToken(item.id)}/${item.id}`;
      const out: MemberItem = { ...item };
      const tracks = (await captions.langs(item.id)).map((lang) => ({ lang, url: `${at}/captions-${lang}.vtt` }));
      if (tracks.length) out.captions = tracks;
      const link = await lib.byVideo(item.id);
      const file = link && (await media.get(link.media_id));
      if (!link || !file || file.state !== "ready") return out;
      out.media_url = `${at}/original`;
      const variants = await media.variants(file.id);
      if (variants.some((v) => v.variant === "poster")) out.poster_url = `${at}/${POSTER_NAME}`;
      if (link.transcode_state === "ready" && variants.some((v) => v.variant.startsWith("hls_"))) out.hls_url = `${at}/master.m3u8`;
      return out;
    }));
  } catch (e) {
    console.error("[media] video addresses", (e as Error).message);
    return items;
  }
}

const missing = () => new MediaError(404, "no such media", { code: "not_found" });

interface Served { obj: RangedObject; type: string }
async function fileFor(videoId: string, name: string, label: string | null): Promise<Served> {
  const db = await contentDb();
  const caption = label === null ? /^captions-(en|te)\.vtt$/.exec(name) : null;
  if (caption) {
    const vtt = await new CaptionRepo(db).get(videoId, caption[1]);
    if (vtt === undefined) throw missing();
    return { obj: bufferObject(Buffer.from(vtt)), type: "text/vtt; charset=utf-8" };
  }
  const link = await new LibraryRepo(db).byVideo(videoId);
  const media = new MediaRepo(db);
  const file = link && (await media.get(link.media_id));
  if (!link || !file || file.state !== "ready" || !file.object_key) throw missing();
  const variants = await media.variants(file.id);
  const read = async (key: string, type: string): Promise<Served> => {
    const obj = await storedObject(objectStore(), key); // the size only: the bytes are read as the request asks for them (S-303)
    if (!obj) throw missing();
    return { obj, type };
  };
  if (label !== null) {
    const rendition = RENDITIONS.find((r) => r.label === label);
    if (!rendition || !(name === PLAYLIST_NAME || /^seg\d{5}\.ts$/.test(name)) || !variants.some((v) => v.variant === "hls_" + label)) throw missing();
    return read(renditionKey(file.id, `${label}/${name}`), name === PLAYLIST_NAME ? "application/vnd.apple.mpegurl" : "video/mp2t");
  }
  if (name === "original") return read(file.object_key, file.content_type);
  if (name === POSTER_NAME && variants.some((v) => v.variant === "poster")) return read(renditionKey(file.id, POSTER_NAME), "image/jpeg");
  if (name === "master.m3u8" && link.transcode_state === "ready") {
    const streams = RENDITIONS.filter((r) => variants.some((v) => v.variant === "hls_" + r.label))
      .map((r) => `#EXT-X-STREAM-INF:BANDWIDTH=${(r.videoKbps + r.audioKbps) * 1000},RESOLUTION=${r.width}x${r.height}\n${r.label}/${PLAYLIST_NAME}\n`);
    if (streams.length) return { obj: bufferObject(Buffer.from("#EXTM3U\n" + streams.join(""))), type: "application/vnd.apple.mpegurl" };
  }
  throw missing();
}

type Send = (res: Response, obj: RangedObject, mime: string, cache: string, o?: SendOptions) => Promise<void>;
type Handle = (fn: (req: Request, res: Response) => Promise<unknown>) => RequestHandler;

/** The routes, mounted by router.ts before the upload switch: captions of linked videos need no uploads. With serving off they do not exist. */
export function videoRouter(handle: Handle, send: Send): Router {
  setMemberItemDecorator(decorate);
  setApprovalCheck(captionsUnchanged);
  const r = Router();
  r.use((_req, _res, next) => (videoServing() ? next() : next("router")));

  const play = handle(async (req, res) => {
    const { token, videoId, name, label } = req.params as Record<string, string | undefined>;
    if (!tokenOk(token!, videoId!)) throw new MediaError(403, "the link has expired or is not valid", { code: "link_expired" });
    if (!(await liveNow(videoId!))) throw missing();
    const f = await fileFor(videoId!, name!, label ?? null);
    await send(res, f.obj, f.type, "private, no-store", { range: req.headers.range, headOnly: req.method === "HEAD" }); // as the content route: nothing private is kept
  });
  r.get("/play/:token/:videoId/:name", play);
  r.get("/play/:token/:videoId/:label/:name", play);

  const admin = requireRole("admin");
  /** Only the proposer writes captions, so the administrator who approves has not written any of what they approve. */
  const ownPending = async (videoId: string, adminId: string): Promise<void> => {
    const v = await new VideoStore(identityDb()).get(videoId);
    if (!v) throw missing();
    if (v.created_by !== adminId) throw new MediaError(403, "only the administrator who proposed the item can change its captions", { code: "proposer_only" });
    if (v.status !== "pending") throw new MediaError(409, "captions can be changed only while the item waits for approval", { code: "not_pending" });
  };
  const langOf = (req: Request): CaptionLang => {
    const l = String(req.params.lang);
    if (!(CAPTION_LANGS as readonly string[]).includes(l)) throw missing();
    return l as CaptionLang;
  };
  r.get("/admin/videos/:videoId/captions", admin, handle(async (req, res) => {
    const id = String(req.params.videoId);
    const { captions, hash } = await captionsHash(id);
    res.setHeader("Cache-Control", "no-store");
    res.json({ video_id: id, captions, captions_hash: hash });
  }));
  r.put("/admin/videos/:videoId/captions/:lang", admin, express.json({ limit: "96kb" }), requireMfa, handle(async (req, res) => {
    const id = String(req.params.videoId), lang = langOf(req);
    await ownPending(id, req.person!.id);
    const vtt = checkCaptions((req.body as { vtt?: unknown } | undefined)?.vtt);
    await new CaptionRepo(await contentDb()).set(id, lang, vtt, new Date().toISOString());
    await auditAsync(req.person!.id, "media.captions.set", "vcast:" + id, { lang, bytes: Buffer.byteLength(vtt) });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, video_id: id, lang });
  }));
  r.delete("/admin/videos/:videoId/captions/:lang", admin, requireMfa, handle(async (req, res) => {
    const id = String(req.params.videoId), lang = langOf(req);
    await ownPending(id, req.person!.id);
    await new CaptionRepo(await contentDb()).remove(id, lang);
    await auditAsync(req.person!.id, "media.captions.remove", "vcast:" + id, { lang });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, video_id: id, lang });
  }));
  return r;
}
