import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { SimulatedScanner } from "../../server/civic/media/scannerSim";
import { setMediaScanner } from "../../server/civic/issues/media";
import { contentDb, setContentDb } from "../../server/media/db";
import { sweepMultipart } from "../../server/media/multipart";
import { MediaRepo, MultipartRepo } from "../../server/media/repo";
import { S3ObjectStore, s3ConfigFromEnv } from "../../server/media/s3Store";
import { abortOwnUpload, completeUpload, createUpload, quarantineKey, readBytes, readableRow, setObjectStore, type Actor } from "../../server/media/service";
import { mkPerson } from "../civic/notify/helpers";

/**
 * Uploads in parts against a real S3-compatible server (S-306). Skipped unless one is named, as tests/civic/media.minio.test.ts:
 * MEDIA_TEST_S3_ENDPOINT, MEDIA_TEST_S3_ACCESS_KEY_ID, MEDIA_TEST_S3_SECRET_ACCESS_KEY (a throwaway MinIO; the run makes its own bucket).
 * The files are invented (a counted pattern wrapped as a JPEG); the scanner is the SIMULATED one.
 */
const endpoint = process.env.MEDIA_TEST_S3_ENDPOINT;
const bucket = "pp-parts-" + crypto.randomBytes(6).toString("hex");
const MB = 1024 * 1024;
const env = {
  MEDIA_OBJECT_STORE: "s3", MEDIA_S3_ENDPOINT: endpoint ?? "", MEDIA_S3_BUCKET: bucket, MEDIA_S3_ACCESS_KEY_ID: process.env.MEDIA_TEST_S3_ACCESS_KEY_ID ?? "",
  MEDIA_S3_SECRET_ACCESS_KEY: process.env.MEDIA_TEST_S3_SECRET_ACCESS_KEY ?? "", MEDIA_S3_SSE: process.env.MEDIA_TEST_S3_SSE ?? "", MEDIA_S3_PART_BYTES: String(5 * MB),
  MEDIA_UPLOADS_ENABLED: "1", MEDIA_MULTIPART_UPLOADS: "1", MEDIA_MAX_BYTES_VIDEO_POSTER: String(64 * MB),
};
const saved = { ...process.env };
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
/** A JPEG-shaped file of about `size` bytes with a counted body. Purpose `video_poster` is public and not app-encrypted, so the stored bytes can be compared. */
function jpegOf(size: number): Buffer {
  const body = Buffer.alloc(size - 14);
  for (let i = 0; i < body.length; i++) body[i] = i % 251;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), body, Buffer.from([0xff, 0xd9])]);
}

describe.skipIf(!endpoint)("S3 store: uploads in parts and their clean-up (S-306)", () => {
  let store: S3ObjectStore;
  let dir = "";
  const admin: Actor = { id: "", isAdmin: true, isReviewer: true };
  const open = async () => (await store.listMultipart("quarantine")).length;

  beforeAll(async () => { store = new S3ObjectStore(s3ConfigFromEnv(env).config!); await store.createBucket(); });
  beforeEach(async () => {
    resetDbForTests(); migrate();
    Object.assign(process.env, env);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-parts-"));
    process.env.MEDIA_STORE_DIR = dir;
    setObjectStore(null); setMediaScanner(new SimulatedScanner());
    for (const u of await store.listMultipart("quarantine")) await store.abortMultipart(u.key, u.uploadId);
  });
  afterEach(async () => { setMediaScanner(null); (await contentDb()).close(); setContentDb(null); setObjectStore(null); fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved }; });

  async function start(size: number) {
    const p = await mkPerson({ unit: null });
    const file = jpegOf(size);
    const who = { ...admin, id: p.id };
    const t = await createUpload(who, { purpose: "video_poster", filename: "a.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: sha(file) });
    return { who, file, t, id: t.upload_id };
  }
  const sendPart = (url: string, body: Buffer) => fetch(url, { method: "PUT", body: new Uint8Array(body) });

  it("@E2E-526 a large file goes up in parts, each of the signed size, is joined at the bucket, scanned and read back byte for byte", async () => {
    const { who, file, t, id } = await start(12 * MB + 321);
    const mp = t.multipart!;
    expect([t.url, mp.part_size, mp.part_count, mp.parts.map((p) => p.size)]).toEqual(["", 5 * MB, 3, [5 * MB, 5 * MB, 2 * MB + 321]]);
    expect(await open()).toBe(1);
    // a part of the wrong size is refused by the bucket: the size is part of the signature
    expect((await sendPart(mp.parts[0].url, file.subarray(0, 5 * MB - 1))).ok).toBe(false);
    const etags: { number: number; etag: string }[] = [];
    for (const p of mp.parts) {
      const from = (p.number - 1) * mp.part_size;
      const res = await sendPart(p.url, file.subarray(from, from + p.size));
      expect(res.status, "part " + p.number).toBe(200);
      etags.push({ number: p.number, etag: res.headers.get("etag")! });
    }
    // an incomplete or wrong list is refused and leaves the upload open for a right one
    await expect(completeUpload(who.id, id, new Date(), { parts: etags.slice(0, 2) })).rejects.toMatchObject({ status: 400, extra: { code: "parts_invalid" } });
    await expect(completeUpload(who.id, id, new Date(), { parts: [etags[0], etags[1], { number: 3, etag: '"00000000000000000000000000000000"' }] })).rejects.toMatchObject({ status: 409, extra: { code: "parts_not_joined" } });
    expect(await completeUpload(who.id, id, new Date(), { parts: etags })).toEqual({ media_id: id, state: "ready" });
    expect(await open()).toBe(0);
    expect(sha(await readBytes(await readableRow(id)))).toBe(sha(file));
    expect(await new MultipartRepo(await contentDb()).get(id)).toBeUndefined();
  }, 120_000);

  it("@E2E-527 an aborted upload leaves nothing at the bucket; an abandoned one and a stray one are swept", async () => {
    // the owner aborts after sending one part
    const a = await start(11 * MB);
    expect((await sendPart(a.t.multipart!.parts[0].url, a.file.subarray(0, 5 * MB))).status).toBe(200);
    expect(await open()).toBe(1);
    await abortOwnUpload(a.who.id, a.id);
    expect(await open()).toBe(0);
    expect(await store.listParts(quarantineKey(a.id), "gone").catch(() => "gone")).toBe("gone"); // the upload id no longer exists
    const row = await new MediaRepo(await contentDb()).get(a.id);
    expect([row!.state, row!.reject_reason]).toEqual(["rejected", "aborted"]);
    await expect(completeUpload(a.who.id, a.id, new Date(), { parts: [] })).rejects.toMatchObject({ status: 409, extra: { code: "already_completed" } });
    await expect(abortOwnUpload(a.who.id, a.id)).rejects.toMatchObject({ status: 409, extra: { code: "not_abortable" } });
    expect((await new MultipartRepo(await contentDb()).get(a.id))).toBeUndefined();

    // nobody finishes this one: the sweep takes it after the unattached window, and not before
    const b = await start(11 * MB);
    expect(await sweepMultipart(new Date(Date.now() + 3_600_000))).toMatchObject({ aborted: 0, orphans: 0 });
    expect(await open()).toBe(1);
    expect(await sweepMultipart(new Date(Date.now() + 25 * 3_600_000))).toMatchObject({ aborted: 1, failed: 0 });
    expect(await open()).toBe(0);
    expect((await new MediaRepo(await contentDb()).get(b.id))!.reject_reason).toBe("expired");

    // an upload at the bucket that no row knows (a crash between the two steps) is aborted too
    const stray = await store.createMultipart(quarantineKey("f".repeat(32)), { "content-type": "image/jpeg" });
    expect(stray).toBeTruthy();
    expect(await open()).toBe(1);
    expect(await sweepMultipart(new Date(Date.now() + 25 * 3_600_000))).toMatchObject({ aborted: 0, orphans: 1 });
    expect(await open()).toBe(0);
  }, 120_000);
});
