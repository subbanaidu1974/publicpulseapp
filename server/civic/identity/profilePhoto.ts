/**
 * Profile photo, mounted at /api/v1/civic/identity/photo (server/civic/identity/routes.ts). Optional, for the signed-in person only.
 *
 *  PUT    /photo   raw image body (JPEG or PNG; the browser re-encodes anything else to JPEG first) -> 200 {ok:true}. Replaces any earlier photo.
 *  GET    /photo   the person's own photo (private, not cacheable by shared caches), 404 when there is none.
 *  DELETE /photo   removes it.
 *
 * The upload goes through the same intake as issue photos (size cap, type sniffed from the bytes, safety scan, metadata stripped, encrypted at rest).
 * The photo is shown only to its owner: there is no route that serves it to anyone else and it can never be attached to a report. It is deleted with
 * the account. Whether to ever show it to others (for example next to a reply) is a separate decision that needs the privacy notice updated first.
 */
import express, { Router } from "express";
import { auditAsync, requireAuth } from "../core";
import { MediaError, getMediaAsync, maxUploadBody, readMediaFile, profilePhotoIdAsync, removeProfilePhotoAsync, setProfilePhotoAsync, storeMedia } from "../issues/media";
import { UPLOADS_OFF_MESSAGE, residentUploadsEnabled } from "../../residentUploads";
import { storedOrLocal } from "../../media/serve";

export function createProfilePhotoRouter(auth: express.RequestHandler = requireAuth): Router {
  const r = Router();
  r.put("/photo", auth, (req, res, next) => { if (residentUploadsEnabled()) return next(); res.status(403).json({ error: UPLOADS_OFF_MESSAGE, code: "uploads_disabled" }); }, (req, res, next) => express.raw({ type: () => true, limit: maxUploadBody() })(req, res, next), async (req, res, next) => {
    try {
      const data = Buffer.isBuffer(req.body) ? req.body : null;
      if (!data || !data.length) throw new MediaError(400, "no file in request");
      const stored = await storeMedia(req.person!.id, data, String(req.headers["content-type"] ?? ""), new Date(), { expectKind: "photo" });
      await setProfilePhotoAsync(req.person!.id, stored.id);
      await auditAsync(req.person!.id, "identity.photo.set", "profile_photo", { bytes: stored.bytes });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  r.get("/photo", auth, async (req, res, next) => {
    try {
      const id = await profilePhotoIdAsync(req.person!.id);
      const row = id ? await getMediaAsync(id) : null;
      const buf = row ? await storedOrLocal("issue_media", row.id, () => readMediaFile(row)) : null;
      if (!row || !buf) return void res.status(404).json({ error: "no photo" });
      res.set({ "Content-Type": row.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'" });
      res.send(buf);
    } catch (e) { next(e); }
  });
  r.delete("/photo", auth, async (req, res, next) => {
    try {
      const had = await removeProfilePhotoAsync(req.person!.id);
      if (had) await auditAsync(req.person!.id, "identity.photo.remove", "profile_photo", {});
      res.json({ ok: true, removed: had });
    } catch (e) { next(e); }
  });
  // a refused upload (wrong type, too large, scan rejected, daily limit) keeps the MediaError status and its code
  r.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof MediaError) return void res.status(err.status).json({ error: err.message, ...err.extra });
    if ((err as { type?: string })?.type === "entity.too.large") return void res.status(413).json({ error: "upload too large", code: "too_large" });
    next(err);
  });
  return r;
}
