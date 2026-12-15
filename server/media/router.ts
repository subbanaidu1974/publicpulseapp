/**
 * Media storage routes (S-258), mounted at /api/v1/civic/media after the media hub. Everything is behind MEDIA_UPLOADS_ENABLED=1 (off by
 * default): when off, requests pass straight through this router. Ids are constrained, so the hub's paths and `/videos` are never captured.
 */
import crypto from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { hasRoleAsync, requireAuth, requireRole } from "../civic/core";
import { requireMfa } from "../civic/admin/routes";
import { Bad } from "../civic/videocast";
import { isProductionEnv } from "../civic/guards";
import { MediaError, setMediaScanner } from "../civic/issues/media";
import { asyncRoute } from "../data/http";
import { sendError as sendApiError } from "../http/errors";
import { idempotent } from "../http/idempotency";
import { matches } from "../http/etag";
import { inUseByLibrary, isVideoId, listLibraryVideos, memberMayPlay, registerLibraryVideo, replaceLibraryVideo, takedownLibraryVideo, transcodeState } from "./admin";
import { scannerFromEnv } from "./clamd";
import { LocalObjectStore } from "./objectStore";
import { storeConfigProblems } from "./storeSelect";
import { contentDb } from "./db";
import { immutableCache } from "./delivery";
import "./purge"; // registers the hourly purge job
import "./erasure"; // registers the account-erasure hook and its purge job
import "./transcode/queue"; // registers the transcode job (does nothing unless MEDIA_TRANSCODER is set)
import { transcodeProblems } from "./transcode/transcoder";
import { MediaRepo, type MediaObjectRow } from "./repo";
import { RULES, type Purpose } from "./purposes";
import { bufferObject, sendObject, storedObject } from "./range";
import { usageReport } from "./usage"; // also registers the daily budget check
import { videoRouter } from "./videoServe";
import { kickScanQueue } from "./scanQueue"; // also registers the scan queue job (does nothing unless MEDIA_SCAN_QUEUE=1)
import "./multipart"; // registers the sweep of unfinished uploads in parts
import { abortOwnUpload, completeUpload, createUpload, deleteMedia, describeMedia, isMediaId, isPublicRow, mayReadPrivate, objectStore, readableRow, readBytes, receiveUpload, storeKind, uploadsEnabled, type Actor } from "./service";

/** The reasons this process must not start; empty when uploads are off. */
export function mediaProductionProblems(): string[] {
  const production = isProductionEnv();
  // The scanner applies to every upload path, whether or not the media routes are on.
  const simulated = production && (process.env.MEDIA_SCANNER ?? "").trim() === "simulated" ? ["MEDIA_SCANNER=simulated is a test stand-in: it finds a file infected only when it carries a marker string"] : [];
  if (!uploadsEnabled()) return simulated;
  return [
    ...simulated,
    ...transcodeProblems(process.env, production),
    ...storeConfigProblems(production),
    ...(production && storeKind() === "local" ? ["MEDIA_UPLOADS_ENABLED=1 with the local-folder object store (it is for development; an S3-compatible store is needed, S-257)"] : []),
  ];
}

const DEFAULT_CODES: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 410: "gone", 413: "too_large", 415: "unsupported_type", 422: "unprocessable", 429: "rate_limited" };
/** S-265: the body each refusal always had, plus `code` (the route's own, else one by status), `message` and `request_id`. */
function sendError(res: Response, e: unknown): void {
  res.setHeader("Cache-Control", "no-store");
  if (e instanceof MediaError) return sendApiError(res, e.status, typeof e.extra?.code === "string" ? e.extra.code : DEFAULT_CODES[e.status] ?? (e.status < 500 ? "bad_request" : "error"), e.message, { error: e.message, ...e.extra });
  // The broadcast rules (text, limits, who may approve) answer in their own codes.
  if (e instanceof Bad) return sendApiError(res, e.code === "not_found" ? 404 : ["same_person", "not_pending", "not_live", "too_many_pending", "library_full"].includes(e.code) ? 409 : 400, e.code, e.message, { error: e.message });
  console.error("[media]", (e as Error).message);
  sendApiError(res, 500, "error", "server error", { error: "server error" });
}
const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  asyncRoute(async (req, res) => { try { await fn(req, res); } catch (e) { sendError(res, e); } });

/** Skip the route unless the parameter looks like one of our ids. */
const idParam = (name: string): RequestHandler => (req, _res, next) => (isMediaId(String(req.params[name])) ? next() : next("route"));

async function actorOf(req: Request): Promise<Actor> {
  const id = req.person!.id;
  const isAdmin = await hasRoleAsync(id, "admin");
  return { id, isAdmin, isReviewer: isAdmin || (await hasRoleAsync(id, "moderator")) };
}

/** Bytes already in memory (an unencrypted public file is not: see sendRow). `sha` (a public object's stored digest) becomes the ETag, so a copy that is still current is answered 304 without the bytes (S-268). */
const sendBytes = (res: Response, data: Buffer, mime: string, cache: string, range?: string, sha?: string | null, ifNoneMatch?: string): Promise<void> => sendObject(res, bufferObject(data), mime, cache, { range, sha, ifNoneMatch });

/** A ready file: streamed from the store, only the bytes a Range asks for (S-303). A sealed (app-encrypted) file is opened whole first: it is a small photo or recording, and cannot be read in pieces. */
async function sendRow(res: Response, row: MediaObjectRow, cache: string, range?: string, ifNoneMatch?: string): Promise<void> {
  const sha = isPublicRow(row) ? row.stored_sha256 : undefined;
  if (RULES[row.purpose as Purpose].appEncrypt) return sendBytes(res, await readBytes(row), row.content_type, cache, range, sha, ifNoneMatch);
  const obj = await storedObject(objectStore(), row.object_key!);
  if (!obj) throw new MediaError(404, "no such media", { code: "not_found" });
  return sendObject(res, obj, row.content_type, cache, { range, sha, ifNoneMatch });
}

export function createMediaStoreRouter(): Router {
  const problems = mediaProductionProblems();
  if (problems.length) throw new Error("media storage refuses to start in production: " + problems.join("; "));
  // MEDIA_SCANNER=clamd covers every upload path, whether or not the media routes are on.
  const scanner = scannerFromEnv();
  if (scanner) setMediaScanner(scanner);
  const mediaStoreRouter = Router();
  mediaStoreRouter.use(videoRouter(handle, sendObject)); // S-260: off unless MEDIA_VIDEO_SERVING=1
  mediaStoreRouter.use((_req, _res, next) => (uploadsEnabled() ? next() : next("router")));

  mediaStoreRouter.post("/uploads", requireAuth, express.json({ limit: "4kb" }), handle(async (req, res) => {
    const ticket = await createUpload(await actorOf(req), (req.body ?? {}) as Record<string, unknown>);
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(ticket);
  }));

  // The upload URL of the local store. As with a presigned S3 URL, the signature is the authority: no session is involved.
  mediaStoreRouter.put("/blob", (req: Request, res: Response, next: NextFunction) => {
    const store = objectStore();
    if (!(store instanceof LocalObjectStore)) return next("route");
    const check = store.verify("PUT", req.query as Record<string, unknown>);
    if (check.ok === false) return sendError(res, new MediaError(403, check.reason === "expired" ? "the upload URL has expired" : "the upload URL is not valid", { code: check.reason === "expired" ? "upload_url_expired" : "bad_signature" }));
    express.raw({ type: () => true, limit: check.req.size })(req, res, (err?: unknown) => {
      if (err) {
        const tooBig = (err as { type?: string }).type === "entity.too.large";
        return sendError(res, new MediaError(tooBig ? 413 : 400, tooBig ? "the file is larger than the upload URL allows" : "the upload could not be read", { code: tooBig ? "size_mismatch" : "upload_invalid" }));
      }
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      receiveUpload(check.req, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), type)
        .then(() => { res.setHeader("Cache-Control", "no-store"); res.status(200).json({ ok: true }); })
        .catch((e) => sendError(res, e));
    });
  });

  // The signed download link of the local store (S-261), for public objects only. The row is checked each time, so a takedown ends it at once.
  mediaStoreRouter.get("/blob", (req: Request, res: Response, next: NextFunction) => {
    const store = objectStore();
    if (!(store instanceof LocalObjectStore)) return next("route");
    const check = store.verify("GET", req.query as Record<string, unknown>);
    if (check.ok === false) return sendError(res, new MediaError(403, check.reason === "expired" ? "the link has expired" : "the link is not valid", { code: check.reason === "expired" ? "link_expired" : "bad_signature" }));
    (async () => {
      const found = check.req.key.startsWith("public/") ? await new MediaRepo(await contentDb()).readyByKey(check.req.key) : undefined;
      const data = found ? await store.get(check.req.key) : null;
      if (!found || !data) throw new MediaError(404, "no such media", { code: "not_found" });
      await sendBytes(res, data, found.content_type, immutableCache((check.req.exp - Date.now()) / 1000), undefined, found.row.object_key === check.req.key ? found.row.stored_sha256 : crypto.createHash("sha256").update(check.req.key).digest("hex"), req.get("If-None-Match")); // a variant: the key names its bytes
    })().catch((e) => sendError(res, e));
  });

  mediaStoreRouter.get("/admin/usage", requireAuth, handle(async (req, res) => {
    if (!(await actorOf(req)).isAdmin) throw new MediaError(403, "only an administrator may read the usage report", { code: "forbidden" });
    res.setHeader("Cache-Control", "no-store");
    res.json(await usageReport());
  }));

  // ---- Admin media API v2 (S-269): library videos held by the store. Changes need an administrator, a second factor and are audited. ----
  const adminOnly = requireRole("admin");
  const videoParam: RequestHandler = (req, _res, next) => (isVideoId(String(req.params.videoId)) ? next() : next("route"));
  const admin = (req: Request) => ({ id: req.person!.id, isAdmin: true, isReviewer: true });
  mediaStoreRouter.get("/admin/library-videos", adminOnly, handle(async (req, res) => {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new MediaError(400, "limit must be a whole number from 1 to 200", { code: "invalid_limit" });
    res.setHeader("Cache-Control", "no-store");
    res.json(await listLibraryVideos(req.person!.id, limit, typeof req.query.cursor === "string" ? req.query.cursor : null));
  }));
  mediaStoreRouter.post("/admin/library-videos", adminOnly, express.json({ limit: "16kb" }), requireMfa, handle(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(await registerLibraryVideo(req.person!.id, (req.body ?? {}) as Record<string, unknown>));
  }));
  mediaStoreRouter.post("/admin/library-videos/:videoId/replace", videoParam, adminOnly, express.json({ limit: "16kb" }), requireMfa, handle(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(await replaceLibraryVideo(req.person!.id, req.params.videoId, (req.body ?? {}) as Record<string, unknown>));
  }));
  mediaStoreRouter.post("/admin/library-videos/:videoId/takedown", videoParam, adminOnly, express.json({ limit: "16kb" }), requireMfa, handle(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await takedownLibraryVideo(admin(req), req.params.videoId, (req.body ?? {}) as Record<string, unknown>));
  }));
  mediaStoreRouter.get("/admin/videos/:videoId/transcode", videoParam, adminOnly, handle(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await transcodeState(req.params.videoId));
  }));

  // Idempotency-Key (S-265): a client that did not see the answer repeats the call with the same key and gets the same answer, instead of 409 already_completed.
  mediaStoreRouter.post("/uploads/:uploadId/complete", idParam("uploadId"), requireAuth, express.json({ limit: "64kb" }), idempotent(), handle(async (req, res) => {
    const out = await completeUpload(req.person!.id, req.params.uploadId, new Date(), (req.body ?? {}) as { parts?: unknown });
    res.setHeader("Cache-Control", "no-store");
    if (out.state === "scanning") { kickScanQueue(); return void res.status(202).json(out); } // queued: poll GET /:mediaId until it is ready or rejected (S-306)
    res.json(out);
  }));

  // The owner throws away an upload that is not finished (S-306): the parts at the bucket and the quarantine copy go, and the id can never become ready.
  mediaStoreRouter.post("/uploads/:uploadId/abort", idParam("uploadId"), requireAuth, handle(async (req, res) => {
    await abortOwnUpload(req.person!.id, req.params.uploadId);
    res.setHeader("Cache-Control", "no-store");
    res.status(204).end();
  }));

  mediaStoreRouter.get("/:mediaId", idParam("mediaId"), requireAuth, handle(async (req, res) => {
    const view = await describeMedia(await actorOf(req), req.params.mediaId);
    res.setHeader("Cache-Control", "no-store");
    res.json(view);
  }));

  // Public material needs no session; private material needs one and the right to read it. Anything not `ready` does not exist here.
  mediaStoreRouter.get("/:mediaId/content", idParam("mediaId"), (req: Request, res: Response, next: NextFunction) => {
    readableRow(req.params.mediaId).then(async (row) => {
      if (isPublicRow(row)) return sendRow(res, row, "public, max-age=300", req.headers.range, req.get("If-None-Match"));
      res.locals.mediaRow = row;
      next();
    }).catch((e) => sendError(res, e));
  }, requireAuth, handle(async (req, res) => {
    const row = res.locals.mediaRow as Awaited<ReturnType<typeof readableRow>>;
    if (!mayReadPrivate(row, await actorOf(req)) && !(await memberMayPlay(row))) throw new MediaError(403, "you may not read this file", { code: "forbidden" });
    await sendRow(res, row, "private, no-store", req.headers.range);
  }));

  mediaStoreRouter.delete("/:mediaId", idParam("mediaId"), requireAuth, handle(async (req, res) => {
    await deleteMedia(await actorOf(req), req.params.mediaId, new Date(), inUseByLibrary);
    res.setHeader("Cache-Control", "no-store");
    res.status(204).end();
  }));

  return mediaStoreRouter;
}
