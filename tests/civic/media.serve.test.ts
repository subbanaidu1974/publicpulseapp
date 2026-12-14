import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiRouter, loadDatasets } from "../../server/api";
import { getStore } from "../../server/civic/core";
import { setMediaScanner } from "../../server/civic/issues/media";
import { ClamdScanner } from "../../server/media/clamd";
import { purgeErased } from "../../server/media/erasure";
import { purgeMediaNow, runMediaPurge } from "../../server/media/purge";
import { deleteMedia, setObjectStore } from "../../server/media/service";
import { OWNER_PURGE_LIMIT, purgeOwnerRemoved, resetOwnerPurgeHolds } from "../../server/media/owners";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { createProfilePhotoRouter } from "../../server/civic/identity/profilePhoto";
import { PhotoSubmissions } from "../../server/data/repos/photoSubmissions";
import { contentDb, setContentDb } from "../../server/media/db";
import { finalizeMigration, formatFinalizeReport } from "../../server/media/finalize";
import { migrateMedia, rollbackMigration } from "../../server/media/migrate";
import { MediaRepo } from "../../server/media/repo";
import { readStored } from "../../server/media/serve";
import { objectStore } from "../../server/media/storeSelect";
import { admin, call, callRaw, draft, endWorld, freshWorld, openConsultation, startServer, stopServer } from "./consultations/helpers";

/** Migrated files are served from the object store, with the local file as fallback, and local copies go only through finalize (S-259). */
let root = "";
let photos: Server; let base = ""; let api = "";
const saved = { ...process.env };
const DAY = 86_400_000;

beforeAll(async () => {
  await startServer();
  const app = express();
  app.use("/identity", createProfilePhotoRouter((req, _res, next) => { req.person = { id: "p1", tier: "T1" }; next(); }));
  app.use("/api/v1", createApiRouter(loadDatasets()));
  photos = app.listen(0, "127.0.0.1"); await new Promise((r) => photos.once("listening", r));
  base = `http://127.0.0.1:${(photos.address() as AddressInfo).port}/identity/photo`;
  api = `http://127.0.0.1:${(photos.address() as AddressInfo).port}/api/v1`;
});
afterAll(async () => { photos.close(); await stopServer(); });
beforeEach(async () => {
  await freshWorld();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-serve-"));
  for (const [k, d] of [["CIVIC_MEDIA_DIR", "issues"], ["PHOTO_SUBMISSIONS_DIR", "photos"], ["CONSULT_AUDIO_DIR", "audio"], ["MEDIA_STORE_DIR", "store"]]) { process.env[k] = path.join(root, d); fs.mkdirSync(process.env[k]!, { recursive: true }); }
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.PEOPLE_BLACKOUT = "0"; // the election-period pause would hide every photo
  resetOwnerPurgeHolds();
});
afterEach(async () => { endWorld(); (await contentDb()).close(); setContentDb(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("scan-serve"), Buffer.from([0xff, 0xd9])]);
const ogg = () => { const b = Buffer.alloc(4000, 7); b.write("OggS", 0, "latin1"); return b; };
const localFiles = (k: string): string[] => fs.readdirSync(process.env[k]!, { recursive: true }).map(String).filter((f) => !f.endsWith(".gitignore") && fs.statSync(path.join(process.env[k]!, f)).isFile());
const getPhoto = async () => { const r = await fetch(base); return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) }; };
const putPhoto = async () => expect((await fetch(base, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(jpeg) })).status).toBe(200);
const row = async (prefix: string) => (await new MediaRepo(await contentDb()).migrated(prefix + ":"))[0];
/** Move the local files aside, so only the store can answer. */
const hide = (k: string) => { fs.renameSync(process.env[k]!, process.env[k]! + ".aside"); fs.mkdirSync(process.env[k]!); return () => { fs.rmSync(process.env[k]!, { recursive: true }); fs.renameSync(process.env[k]! + ".aside", process.env[k]!); }; };

async function recording() {
  const d = draft();
  (d.clauses[0] as { audio?: unknown }).audio = [{ group: "farmers", file_id: "aud-001", duration_s: 42, status: "recorded" }];
  const { id, creator } = await openConsultation(d as never);
  expect((await callRaw(creator, "POST", `/${id}/audio/upload?clause=1&group=farmers`, ogg(), { "content-type": "audio/ogg" })).status).toBe(201);
  expect((await call(await admin(), "POST", `/${id}/audio/review`, { clause: 1, group: "farmers" })).status).toBe(200);
  return `/${id}/clauses/1/audio/farmers`;
}

describe("serving migrated files (S-259) @E2E-397", () => {
  it("an issue-media file comes from the store once copied, from the local file when the store cannot answer, and not at all once taken down", async () => {
    await putPhoto();
    const before = await getPhoto();
    expect(before.status).toBe(200);
    await migrateMedia({ apply: true });
    const copy = await row("issue_media");
    expect((await readStored("issue_media", copy.id)).state).toBe("stored");

    const restore = hide("CIVIC_MEDIA_DIR");
    expect(await getPhoto()).toEqual(before); // served from the store
    restore();

    await objectStore().delete(copy.object_key!);
    expect((await readStored("issue_media", copy.id)).state).toBe("local");
    expect(await getPhoto()).toEqual(before); // local fallback

    await new MediaRepo(await contentDb()).softDelete(copy.id, new Date().toISOString());
    expect((await getPhoto()).status).toBe(404);
  });

  it("a consultation recording is served from the store with ranges, and from the local file when the copy is damaged", async () => {
    const play = await recording();
    const before = await callRaw(null, "GET", play);
    expect(before.status).toBe(200);
    await migrateMedia({ apply: true, sources: ["consultation_audio"] });

    const restore = hide("CONSULT_AUDIO_DIR");
    const served = await callRaw(null, "GET", play);
    expect(served.status).toBe(200);
    expect(served.bytes).toEqual(before.bytes);
    const part = await callRaw(null, "GET", play, undefined, { range: "bytes=0-3" });
    expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 0-3/4000"]);
    restore();

    await objectStore().put((await row("consultation_audio")).object_key!, Buffer.from("damaged"));
    expect((await callRaw(null, "GET", play)).bytes).toEqual(before.bytes);
  });
});

const PHOTO = "ph_0000000000000001";
async function approvedPhoto() {
  fs.writeFileSync(path.join(process.env.PHOTO_SUBMISSIONS_DIR!, PHOTO + ".jpg"), jpeg);
  const subs = new PhotoSubmissions(identityDb());
  await subs.insert({ id: PHOTO, created_at: "2026-11-27T10:00:00.000Z", state: "TG", ac_no: 5, year: 2023, candidate: "C", claimed_name: "N", relationship: "candidate", holder: "H", contact_enc: "enc", file: PHOTO + ".jpg", mime: "image/jpeg", bytes: jpeg.length, sha256: createHash("sha256").update(jpeg).digest("hex") });
  await subs.decide(PHOTO, "approved", "admin", null, "2026-11-28T10:00:00.000Z");
}
const publicPhoto = async () => { const r = await fetch(api + `/photos/upload-${PHOTO}.jpg`); return { status: r.status, type: r.headers.get("content-type"), bytes: Buffer.from(await r.arrayBuffer()) }; };

describe("the public photo of an approved submission (S-259) @E2E-397", () => {
  it("is served from the store once the local file is gone, answers 404 when withdrawn, and a rejection keeps the picture for the reviewer", async () => {
    await approvedPhoto();
    const before = await publicPhoto();
    expect([before.status, before.type]).toEqual([200, "image/jpeg"]);
    await migrateMedia({ apply: true, sources: ["photo_submission"] });
    await finalizeMigration({ apply: true, windowDays: 0, sources: ["photo_submission"] });
    expect(localFiles("PHOTO_SUBMISSIONS_DIR")).toEqual([]);
    expect(await publicPhoto()).toEqual(before);

    // No longer approved: hidden at once; when the job removes the public copy, the picture is written back beside the submission.
    await new PhotoSubmissions(identityDb()).decide(PHOTO, "rejected", "admin", null, new Date().toISOString());
    expect((await publicPhoto()).status).toBe(404);
    expect(await purgeOwnerRemoved()).toMatchObject({ purged: 1, failed: 0 });
    expect(await row("photo_submission")).toBeUndefined();
    expect(fs.readFileSync(path.join(process.env.PHOTO_SUBMISSIONS_DIR!, PHOTO + ".jpg")).equals(jpeg)).toBe(true);
  });

  it("answers 404 for a copy that was taken down, even while the local file is still there", async () => {
    await approvedPhoto();
    await migrateMedia({ apply: true, sources: ["photo_submission"] });
    expect((await publicPhoto()).status).toBe(200);
    await new MediaRepo(await contentDb()).softDelete((await row("photo_submission")).id, new Date().toISOString());
    expect(localFiles("PHOTO_SUBMISSIONS_DIR")).toEqual([PHOTO + ".jpg"]);
    expect((await publicPhoto()).status).toBe(404);
  });
});

const HOUR = 3_600_000;

describe("a taken-down migrated file stays gone while its owning row exists (S-259, S-262) @E2E-397 @E2E-338", () => {
  const adminActor = { id: "admin-1", isAdmin: true, isReviewer: true };
  const repo = async () => new MediaRepo(await contentDb());

  it("after DELETE and a purge past the recovery window every route still answers 404, the local file untouched; the tombstone goes with the row", async () => {
    await approvedPhoto();
    await putPhoto();
    const play = await recording();
    await migrateMedia({ apply: true });
    const copies = [await row("photo_submission"), await row("issue_media"), await row("consultation_audio")];
    for (const c of copies) await deleteMedia(adminActor, c.id);
    const later = new Date(Date.now() + 30 * DAY);
    expect(await runMediaPurge(later)).toMatchObject({ recovered: 3, failed: 0 });

    for (const c of copies) {
      expect(await (await repo()).get(c.id)).toMatchObject({ state: "deleted", object_key: null });
      expect(await objectStore().get(c.object_key!)).toBeNull(); // the bytes did go
    }
    expect((await publicPhoto()).status).toBe(404);
    expect((await getPhoto()).status).toBe(404);
    expect((await callRaw(null, "GET", play)).status).toBe(404);
    expect(["CIVIC_MEDIA_DIR", "PHOTO_SUBMISSIONS_DIR", "CONSULT_AUDIO_DIR"].map((k) => localFiles(k).length)).toEqual([1, 1, 1]);

    // Not processed again, not re-copied, not rolled back, and its local file is not removed.
    expect(await runMediaPurge(new Date(later.getTime() + HOUR))).toMatchObject({ recovered: 0, failed: 0 });
    expect(await purgeOwnerRemoved()).toMatchObject({ purged: 0, failed: 0 });
    const again = await migrateMedia({ apply: true });
    expect(again.verified).toEqual({ checked: 0, mismatches: [] });
    expect(await rollbackMigration()).toEqual({ removed: 0, failed: 0, kept: 3 });
    expect((await finalizeMigration({ apply: true, windowDays: 0 })).sources.issue_media).toMatchObject({ removed: 0, kept: { copy_not_ready: 1 } });

    // Once the owning row is gone there is nothing to guard.
    fs.rmSync(path.join(process.env.PHOTO_SUBMISSIONS_DIR!, PHOTO + ".jpg"));
    await identityDb().run("DELETE FROM photo_submissions WHERE id = ?", [PHOTO]);
    await putPhoto(); // the profile photo is replaced: its old row goes, and the table is not empty
    expect(await purgeOwnerRemoved()).toMatchObject({ purged: 1, failed: 0 });
    expect(await (await repo()).get(copies[1].id)).toBeUndefined();
  });

  it("tombstones whose owning row is gone do not count toward the per-run limit, but an empty owner table still holds them", async () => {
    const r = await repo();
    const at = new Date().toISOString();
    for (let i = 0; i <= OWNER_PURGE_LIMIT; i++) {
      const id = i.toString(16).padStart(32, "0");
      await r.insertMigrated({ id, owner_id: "o", purpose: "issue_photo", content_type: "image/jpeg", size_bytes: 1, sha256: "0".repeat(64), owner_item: null, object_key: "private/" + id, created_at: at, completed_at: at, retention_until: null, source_ref: "issue_media:" + id });
      await r.softDelete(id, at);
      await r.tombstone(id);
    }
    expect(await purgeOwnerRemoved()).toMatchObject({ purged: 0, held: OWNER_PURGE_LIMIT + 1 }); // the table is empty
    await putPhoto();
    expect(await purgeOwnerRemoved()).toMatchObject({ purged: OWNER_PURGE_LIMIT + 1, held: 0, failed: 0 });
  });

  it("a file finalized and later taken down is skipped as withdrawn by a new run, not reported as missing", async () => {
    await putPhoto();
    await migrateMedia({ apply: true });
    await finalizeMigration({ apply: true, windowDays: 0, sources: ["issue_media"] });
    const copy = await row("issue_media");
    await deleteMedia(adminActor, copy.id);
    const skipped = { seen: 1, failed: 0, alreadyDone: 0, skipped: { withdrawn: 1 }, problems: {} };
    expect((await migrateMedia({ apply: true })).sources.issue_media).toMatchObject(skipped);
    await runMediaPurge(new Date(Date.now() + 30 * DAY));
    expect((await migrateMedia({ apply: true })).sources.issue_media).toMatchObject(skipped);
  });

  it("rollback keeps a taken-down copy whose bytes are not purged yet", async () => {
    await putPhoto();
    await migrateMedia({ apply: true });
    const copy = await row("issue_media");
    await deleteMedia(adminActor, copy.id);
    expect(await rollbackMigration()).toEqual({ removed: 0, failed: 0, kept: 1 });
    expect((await getPhoto()).status).toBe(404);
    expect(await (await repo()).get(copy.id)).toMatchObject({ state: "deleted" });
  });

  it("a purge-now takedown leaves a tombstone too, and erasure still removes the bytes", async () => {
    await putPhoto();
    await migrateMedia({ apply: true });
    const copy = await row("issue_media");
    await purgeMediaNow(copy.id, "admin-1");
    expect([await objectStore().get(copy.object_key!), (await getPhoto()).status]).toEqual([null, 404]);

    await putPhoto();
    await migrateMedia({ apply: true });
    const second = (await (await repo()).migrated("issue_media:")).find((r) => r.state === "ready")!;
    await (await repo()).eraseOwners([second.owner_id], new Date().toISOString());
    expect(await purgeErased()).toMatchObject({ purged: 1, failed: 0 });
    expect([await objectStore().get(second.object_key!), (await getPhoto()).status]).toEqual([null, 404]);
  });

  it("serves nothing when the content database cannot be read, and the local file when only the store fails", async () => {
    await putPhoto();
    await migrateMedia({ apply: true });
    const before = await getPhoto();
    const working = objectStore();
    setObjectStore(Object.assign(Object.create(working), { get: async () => { throw new Error("store down"); } }));
    try { expect(await getPhoto()).toEqual(before); } finally { setObjectStore(null); }
    const db = await contentDb();
    setContentDb(Object.assign(Object.create(db), { get: async () => { throw new Error("database down"); } }));
    try { expect((await getPhoto()).status).toBe(404); } finally { setContentDb(db); }
  });
});

describe("a submitted photo while the virus scanner is down (S-258) @E2E-339", () => {
  it("answers 503 and saves nothing", async () => {
    setMediaScanner(new ClamdScanner({ host: "127.0.0.1", port: 1 }, 1000));
    const meta = Buffer.from(JSON.stringify({ state: "TG", acNo: 5, relationship: "candidate", claimedName: "A Person", holder: "Photo: A Person", contact: "person@example.org", consent: true })).toString("base64");
    try {
      const r = await fetch(api + "/photos/submissions", { method: "POST", headers: { "content-type": "image/jpeg", "x-photo-meta": meta }, body: new Uint8Array(jpeg) });
      expect([r.status, (await r.json()).code]).toEqual([503, "scanner_unavailable"]);
    } finally { setMediaScanner(null); }
    expect(localFiles("PHOTO_SUBMISSIONS_DIR")).toEqual([]);
    expect(getStore("identity").prepare("SELECT COUNT(*) AS n FROM photo_submissions").get()).toMatchObject({ n: 0 });
  });
});

describe("removing local copies (S-259) @E2E-397", () => {
  async function seed() {
    await putPhoto();
    const play = await recording();
    await approvedPhoto();
    await migrateMedia({ apply: true });
    return play;
  }
  const all = () => ["CIVIC_MEDIA_DIR", "CONSULT_AUDIO_DIR", "PHOTO_SUBMISSIONS_DIR"].map(localFiles);

  it("is a dry run by default, waits for the stated window, refuses sources not served from the store, and keeps what does not verify", async () => {
    const play = await seed();
    const before = all();
    const served = [(await getPhoto()).bytes, (await callRaw(null, "GET", play)).bytes];
    const later = new Date(Date.now() + 8 * DAY);

    await expect(finalizeMigration({ apply: true })).rejects.toThrow(/rollback window/);
    const noWindow = await finalizeMigration();
    expect(noWindow.sources.issue_media).toMatchObject({ wouldRemove: 0, kept: { window_not_set: 1 } });
    const early = await finalizeMigration({ apply: true, windowDays: 7 });
    expect(early.sources.issue_media).toMatchObject({ removed: 0, kept: { in_rollback_window: 1 } });
    const dry = await finalizeMigration({ windowDays: 7, now: later });
    expect(dry.mode).toBe("dry-run");
    expect(dry.sources.issue_media).toMatchObject({ wouldRemove: 1, removed: 0 });
    expect(dry.sources.photo_submission).toMatchObject({ wouldRemove: 1, removed: 0, refused: null });
    // A source that is not served from the store is refused, whatever else holds.
    const unserved = await finalizeMigration({ apply: true, windowDays: 0, served: ["issue_media"], sources: ["photo_submission"] });
    expect(unserved.sources.photo_submission).toMatchObject({ refused: "not_served_from_store", seen: 0, removed: 0 });
    expect(formatFinalizeReport(unserved)).toContain("photo_submission: refused");
    expect(all()).toEqual(before);

    const audio = await row("consultation_audio");
    const good = await objectStore().get(audio.object_key!);
    await objectStore().put(audio.object_key!, Buffer.from("damaged"));
    const unverified = await finalizeMigration({ apply: true, windowDays: 7, now: later, sources: ["consultation_audio"] });
    expect(unverified.sources.consultation_audio).toMatchObject({ removed: 0, kept: { copy_not_verified: 1 } });
    expect(all()).toEqual(before);
    await objectStore().put(audio.object_key!, good!);

    const done = await finalizeMigration({ apply: true, windowDays: 7, now: later });
    expect([done.sources.issue_media!.removed, done.sources.consultation_audio!.removed, done.sources.photo_submission!.removed]).toEqual([1, 1, 1]);
    expect(all()).toEqual([[], [], []]);
    expect([(await getPhoto()).bytes, (await callRaw(null, "GET", play)).bytes]).toEqual(served);
    expect(getStore("audit").prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'media.local_removed'").get()).toMatchObject({ n: 3 });

    // Run again: nothing left to do, and the migration still reports the copies as done.
    expect((await finalizeMigration({ apply: true, windowDays: 0 })).sources.issue_media).toMatchObject({ removed: 0, alreadyRemoved: 1 });
    expect((await migrateMedia({ apply: true })).sources.issue_media).toMatchObject({ alreadyDone: 1, failed: 0 });
    // Rollback may no longer remove the only copy of a finalized file.
    expect(await rollbackMigration()).toEqual({ removed: 0, failed: 0, kept: 3 });
    expect([(await getPhoto()).bytes, (await callRaw(null, "GET", play)).bytes]).toEqual(served);
  });
});
