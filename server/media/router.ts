/**
 * Media storage routes (S-258), mounted at /api/v1/civic/media after the media hub. Everything is behind MEDIA_UPLOADS_ENABLED=1 (off by
 * default): when off, requests pass straight through this router. Ids are constrained, so the hub's paths and `/videos` are never captured.
 */
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { hasRoleAsync, requireAuth } from "../civic/core";
import { isProductionEnv } from "../civic/guards";
import { MediaError } from "../civic/issues/media";
import { asyncRoute } from "../data/http";
import { LocalObjectStore } from "./objectStore";
import { contentDb } from "./db";
import { immutableCache } from "./delivery";
import "./purge"; // registers the hourly purge job
import { MediaRepo } from "./repo";
import { usageReport } from "./usage"; // also registers the daily budget check
import { completeUpload, createUpload, deleteMedia, describeMedia, isMediaId, isPublicRow, mayReadPrivate, objectStore, readableRow, readBytes, receiveUpload, storeKind, uploadsEnabled, type Actor } from "./service";

/** The reasons this process must not start; empty when uploads are off. */
export function mediaProductionProblems(): string[] {
  if (!uploadsEnabled() || !isProductionEnv()) return [];
  return storeKind() === "local" ? ["MEDIA_UPLOADS_ENABLED=1 with the local-folder object store (it is for development; an S3-compatible store is needed, S-257)"] : [];
}

function sendError(res: Response, e: unknown): void {
  res.setHeader("Cache-Control", "no-store");
  if (e instanceof MediaError) return void res.status(e.status).json({ error: e.message, ...e.extra });
  console.error("[media]", (e as Error).message);
  res.status(500).json({ error: "server error", code: "error" });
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

function sendBytes(res: Response, data: Buffer, mime: string, cache: string): void {
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Cache-Control", cache);
  res.status(200).end(data);
}

export function createMediaStoreRouter(): Router {
  const problems = mediaProductionProblems();
  if (problems.length) throw new Error("media storage refuses to start in production: " + problems.join("; "));
  const mediaStoreRouter = Router();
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
      sendBytes(res, data, found.content_type, immutableCache((check.req.exp - Date.now()) / 1000));
    })().catch((e) => sendError(res, e));
  });

  mediaStoreRouter.get("/admin/usage", requireAuth, handle(async (req, res) => {
    if (!(await actorOf(req)).isAdmin) throw new MediaError(403, "only an administrator may read the usage report", { code: "forbidden" });
    res.setHeader("Cache-Control", "no-store");
    res.json(await usageReport());
  }));

  mediaStoreRouter.post("/uploads/:uploadId/complete", idParam("uploadId"), requireAuth, handle(async (req, res) => {
    const out = await completeUpload(req.person!.id, req.params.uploadId);
    res.setHeader("Cache-Control", "no-store");
    res.json(out);
  }));

  mediaStoreRouter.get("/:mediaId", idParam("mediaId"), requireAuth, handle(async (req, res) => {
    const view = await describeMedia(await actorOf(req), req.params.mediaId);
    res.setHeader("Cache-Control", "no-store");
    res.json(view);
  }));

  // Public material needs no session; private material needs one and the right to read it. Anything not `ready` does not exist here.
  mediaStoreRouter.get("/:mediaId/content", idParam("mediaId"), (req: Request, res: Response, next: NextFunction) => {
    readableRow(req.params.mediaId).then(async (row) => {
      if (isPublicRow(row)) return sendBytes(res, await readBytes(row), row.content_type, "public, max-age=300");
      res.locals.mediaRow = row;
      next();
    }).catch((e) => sendError(res, e));
  }, requireAuth, handle(async (req, res) => {
    const row = res.locals.mediaRow as Awaited<ReturnType<typeof readableRow>>;
    if (!mayReadPrivate(row, await actorOf(req))) throw new MediaError(403, "you may not read this file", { code: "forbidden" });
    sendBytes(res, await readBytes(row), row.content_type, "private, no-store");
  }));

  mediaStoreRouter.delete("/:mediaId", idParam("mediaId"), requireAuth, handle(async (req, res) => {
    await deleteMedia(await actorOf(req), req.params.mediaId);
    res.setHeader("Cache-Control", "no-store");
    res.status(204).end();
  }));

  return mediaStoreRouter;
}
