import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { issuesDb, surveyDb } from "../../server/civic/core/asyncBridge";
import { deleteAccountAsync } from "../../server/civic/identity/service";
import { readMediaFile, getMediaAsync, storeMedia } from "../../server/civic/issues/media";
import { IssueMedia } from "../../server/data/repos/issueMedia";
import { bucketRules, NONCURRENT_DAYS, RULE_ID } from "../../server/media/bucketRules";
import { contentDb, setContentDb } from "../../server/media/db";
import { purgeErased } from "../../server/media/erasure";
import { finalizeMigration } from "../../server/media/finalize";
import { migrateMedia, rollbackMigration } from "../../server/media/migrate";
import { purgeMediaNow, runMediaPurge } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { S3ObjectStore, s3ConfigFromEnv } from "../../server/media/s3Store";
import { storedOrLocal } from "../../server/media/serve";
import { completeUpload, createUpload, deleteMedia, quarantineKey, readableRow, readBytes, setObjectStore, type Actor } from "../../server/media/service";
import { storeConfigProblems, storeKind } from "../../server/media/storeSelect";
import { mkPerson } from "./notify/helpers";
import { ON_MYSQL } from "./mysqlapp/tables";

/**
 * The S3 adapter and the media journeys against a real S3-compatible server (S-258, S-259, S-262). Skipped unless one is named:
 *   MEDIA_TEST_S3_ENDPOINT, MEDIA_TEST_S3_ACCESS_KEY_ID, MEDIA_TEST_S3_SECRET_ACCESS_KEY, and MEDIA_TEST_S3_SSE=AES256 when the server has a key
 * manager for server-side encryption. Use a throwaway local server (for example MinIO in a container): the run makes its own versioned bucket.
 */
const endpoint = process.env.MEDIA_TEST_S3_ENDPOINT;
const bucket = "pp-test-" + crypto.randomBytes(6).toString("hex");
const env = {
  MEDIA_OBJECT_STORE: "s3", MEDIA_S3_ENDPOINT: endpoint ?? "", MEDIA_S3_BUCKET: bucket, MEDIA_S3_ACCESS_KEY_ID: process.env.MEDIA_TEST_S3_ACCESS_KEY_ID ?? "",
  MEDIA_S3_SECRET_ACCESS_KEY: process.env.MEDIA_TEST_S3_SECRET_ACCESS_KEY ?? "", MEDIA_S3_SSE: process.env.MEDIA_TEST_S3_SSE ?? "", MEDIA_S3_PART_BYTES: String(5 * 1024 * 1024),
};
const saved = { ...process.env };
const T0 = new Date();
const H = 3_600_000, D = 24 * H;
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("scan-" + tag), Buffer.from([0xff, 0xd9])]);
const put = (t: { url: string; headers: Record<string, string> }, body: Buffer, headers = t.headers) => fetch(t.url, { method: "PUT", headers, body: new Uint8Array(body) });

describe.skipIf(!endpoint)("the S3 adapter against a real S3-compatible server @E2E-339 @E2E-338 @E2E-397", () => {
  let store: S3ObjectStore;
  let dir = "";
  const count = async (key: string) => (await store.versions(key))!.length;
  const everything = async () => (await Promise.all(["quarantine", "private", "public"].map((p) => store.list(p)))).flat().map((o) => o.key);

  beforeAll(async () => {
    store = new S3ObjectStore(s3ConfigFromEnv(env).config!);
    await store.createBucket();
    await store.enableVersioning();
  });
  beforeEach(async () => {
    resetDbForTests(); migrate();
    Object.assign(process.env, env);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-minio-"));
    process.env.MEDIA_UPLOADS_ENABLED = "1";
    process.env.CIVIC_MEDIA_DIR = path.join(dir, "issues");
    process.env.PHOTO_SUBMISSIONS_DIR = path.join(dir, "photos");
    process.env.CONSULT_AUDIO_DIR = path.join(dir, "audio");
    setObjectStore(null);
    for (const k of await everything()) await store.delete(k);
  });
  afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved }; });

  it("turns versioning and the 7-day expiry of old versions on, reads them back, and leaves other people's lifecycle rules alone", async () => {
    const fresh = new S3ObjectStore(s3ConfigFromEnv({ ...env, MEDIA_S3_BUCKET: bucket + "-rules" }).config!);
    await fresh.createBucket();
    expect(await bucketRules(fresh, false)).toMatchObject({ versioning: null, rules: [], ok: false, changed: [] });
    expect(await bucketRules(fresh, true)).toMatchObject({ versioning: "Enabled", ok: true, problems: [], changed: ["versioning", "lifecycle"], rules: [{ id: RULE_ID, enabled: true, noncurrentDays: NONCURRENT_DAYS }] });
    expect(await bucketRules(fresh, true)).toMatchObject({ ok: true, changed: [] });
    await fresh.putNoncurrentExpiry("someone-elses-rule", 30);
    expect(await bucketRules(fresh, true)).toMatchObject({ ok: false, changed: [], rules: [{ id: "someone-elses-rule", noncurrentDays: 30 }] });
  });

  it("is selected by the environment, and a half-configured choice is refused rather than falling back to the folder", () => {
    expect(storeKind()).toBe("s3");
    expect(storeConfigProblems(false)).toEqual([]);
    expect(storeConfigProblems(true)).toEqual(endpoint!.startsWith("https:") ? [] : ["MEDIA_S3_ENDPOINT must use https in production"]);
    delete process.env.MEDIA_S3_BUCKET;
    expect(storeConfigProblems(false)).toEqual(["MEDIA_S3_BUCKET is not set"]);
    process.env.MEDIA_OBJECT_STORE = "S4";
    expect(storeConfigProblems(false)).toEqual(["MEDIA_OBJECT_STORE must be local or s3"]);
  });

  it("put, get, head, list and delete; delete removes every version and delete marker of exactly that key", async () => {
    const key = "private/abc123";
    expect([await store.get(key), await store.head(key), await store.list("private")]).toEqual([null, null, []]);
    await store.put(key, Buffer.from("one"), { contentType: "text/plain" });
    await store.put(key, Buffer.from("two"), { contentType: "text/plain" });
    await store.put(key + ".thumb", Buffer.from("neighbour"));
    expect((await store.get(key))!.toString()).toBe("two");
    expect(await store.head(key)).toMatchObject({ key, size: 3 });
    expect((await store.list("private")).map((o) => [o.key, o.size])).toEqual([[key, 3], [key + ".thumb", 9]]);
    expect(await count(key)).toBe(2);
    await store.delete(key);
    expect([await store.get(key), await count(key), await count(key + ".thumb")]).toEqual([null, 0, 1]);
    await store.delete(key); // deleting what is not there is not an error
    await expect(new S3ObjectStore({ ...s3ConfigFromEnv(env).config!, secretAccessKey: "wrong-secret-value" }).delete(key)).rejects.toThrow(/403/);
  });

  it("writes a large object in parts and reads the same bytes back", async () => {
    const big = crypto.randomBytes(11 * 1024 * 1024);
    await store.put("private/big1", big, { contentType: "video/mp4" });
    expect(sha((await store.get("private/big1"))!)).toBe(sha(big));
    await store.delete("private/big1");
    expect(await count("private/big1")).toBe(0);
  });

  it("presigned upload and download links are bound to size, type and time", async () => {
    const body = Buffer.from("hello presigned");
    const t = await store.presignPut("quarantine/p1", { size: body.length, contentType: "image/jpeg", expiresInSeconds: 600 });
    if (env.MEDIA_S3_SSE) expect(t.headers["x-amz-server-side-encryption"]).toBe(env.MEDIA_S3_SSE);
    expect((await put(t, Buffer.concat([body, Buffer.from("!")]))).status).toBe(403);
    expect((await put(t, body, { ...t.headers, "content-type": "text/html" })).status).toBe(403);
    expect(await store.head("quarantine/p1")).toBeNull();
    expect((await put(t, body)).status).toBe(200);
    const g = await store.presignGet("quarantine/p1", { expiresInSeconds: 600, contentType: "image/png" });
    const got = await fetch(g.url);
    expect([got.status, got.headers.get("content-type"), await got.text()]).toEqual([200, "image/png", body.toString()]);
    const old = await store.presignGet("quarantine/p1", { expiresInSeconds: 60, contentType: "image/png", now: new Date(Date.now() - H) });
    expect((await fetch(old.url)).status).toBe(403);
    await store.delete("quarantine/p1");
  });

  const actor = async (admin = false): Promise<Actor> => { const p = await mkPerson(); return { id: p.id, isAdmin: admin, isReviewer: admin }; };
  async function ready(a: Actor, file: Buffer, extra: Record<string, unknown> = {}): Promise<string> {
    const t = await createUpload(a, { purpose: "issue_photo", filename: "a.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: sha(file), ...extra });
    expect((await put(t, file)).status).toBe(200);
    await completeUpload(a.id, t.upload_id);
    return t.upload_id;
  }

  it("the upload journey: ticket, direct PUT, completion; the plain quarantine file leaves no version behind and the stored one is encrypted", async () => {
    const me = await actor();
    const file = jpeg("journey");
    const id = await ready(me, file);
    expect(await count(quarantineKey(id))).toBe(0);
    expect((await store.get(`private/${id}`))!.includes("scan-journey")).toBe(false);
    expect((await readBytes(await readableRow(id))).includes("scan-journey")).toBe(true);
  });

  it("purge after takedown, the orphan sweep and a purge-now leave no version", async () => {
    const admin = await actor(true), me = await actor();
    const mine = await ready(me, jpeg("mine"));
    const published = await ready(admin, jpeg("public"), { purpose: "public_photo" });
    const key = (await readableRow(published)).object_key!;
    await deleteMedia(me, mine);
    await runMediaPurge(new Date(Date.now() + H));
    expect(await count(`private/${mine}`)).toBe(0);
    await purgeMediaNow(published, admin.id);
    expect(await count(key)).toBe(0);
    await store.put("private/orphan1", Buffer.from("left over"));
    await ready(me, jpeg("keeps-the-table-non-empty"));
    const r = await runMediaPurge(new Date(Date.now() + 2 * D));
    expect(r).toMatchObject({ orphans: 1, failed: 0 });
    expect(await count("private/orphan1")).toBe(0);
  });

  it("account erasure removes every version of the person's files", async () => {
    const me = await actor();
    const id = await ready(me, jpeg("erase-me"));
    await deleteAccountAsync(me.id);
    await purgeErased(new Date());
    expect(await count(`private/${id}`)).toBe(0);
    expect(await new MediaRepo(await contentDb()).get(id)).toBeUndefined();
  });

  it("migration rehearsal: dry run, apply, verify, rollback, apply again, finalize", async () => {
    const p = await mkPerson();
    const files: string[] = [];
    for (const tag of ["m1", "m2"]) {
      const m = await storeMedia(p.id, jpeg(tag), "image/jpeg", T0);
      await new IssueMedia(issuesDb()).attach(m.id, "ISSUE-" + tag);
      files.push(m.id);
    }
    const audio = Buffer.concat([Buffer.from("OggS\0\x02"), Buffer.alloc(6 * 1024 * 1024, 5)]); // large enough for the multipart path
    fs.mkdirSync(path.join(process.env.CONSULT_AUDIO_DIR!, "c1"), { recursive: true });
    fs.writeFileSync(path.join(process.env.CONSULT_AUDIO_DIR!, "c1", "1.ogg"), audio);
    // the audio row stands alone here (no consultation behind it), so the foreign key check is off while it is written
    if (!ON_MYSQL) await surveyDb().exec("PRAGMA foreign_keys = OFF");
    await surveyDb().tx(async (t) => {
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 0");
      await t.run("INSERT INTO consultation_audio_files (id, consultation_id, clause_n, group_key, file_id, mime, bytes, sha256, path, uploader_pseudonym, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        ["audio-row-1", "c1", 1, "g", "f1", "audio/ogg", audio.length, sha(audio), "c1/1.ogg", "pseud-1", T0.toISOString()]);
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 1");
    });
    const local = () => [...fs.readdirSync(process.env.CIVIC_MEDIA_DIR!).filter((f) => f !== ".gitignore" && f !== "consultation-audio"), ...fs.readdirSync(path.join(process.env.CONSULT_AUDIO_DIR!, "c1"))].sort();
    const before = local();

    const dry = await migrateMedia({ now: T0 });
    expect([dry.sources.issue_media!.wouldMigrate, dry.sources.consultation_audio!.wouldMigrate]).toEqual([2, 1]);
    expect(await everything()).toEqual([]);

    const applied = await migrateMedia({ apply: true, now: T0 });
    expect(applied.verified).toEqual({ checked: 3, mismatches: [] });

    expect(await rollbackMigration()).toEqual({ removed: 3, failed: 0, kept: 0 });
    expect(await everything()).toEqual([]);
    for (const id of files) expect(await count(`private/${id}`)).toBe(0);
    expect(local()).toEqual(before);

    expect((await migrateMedia({ apply: true, now: T0 })).verified).toEqual({ checked: 3, mismatches: [] });
    const later = new Date(T0.getTime() + 8 * D);
    const dryFinal = await finalizeMigration({ windowDays: 7, now: later });
    expect([dryFinal.sources.issue_media!.wouldRemove, dryFinal.sources.consultation_audio!.wouldRemove]).toEqual([2, 1]);
    expect(local()).toEqual(before);
    const final = await finalizeMigration({ apply: true, windowDays: 7, now: later });
    expect([final.sources.issue_media!.removed, final.sources.consultation_audio!.removed]).toEqual([2, 1]);
    expect(local()).toEqual([]);
    const row = (await getMediaAsync(files[0]))!;
    expect((await storedOrLocal("issue_media", row.id, () => readMediaFile(row)))!.includes("scan-m1")).toBe(true);
    expect(await rollbackMigration()).toEqual({ removed: 0, failed: 0, kept: 3 });
  });
});
