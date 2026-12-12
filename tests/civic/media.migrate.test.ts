import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getStore, migrate, resetDbForTests } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { storeMedia } from "../../server/civic/issues/media";
import { IssueMedia } from "../../server/data/repos/issueMedia";
import { issuesDb } from "../../server/civic/core/asyncBridge";
import { PhotoSubmissions } from "../../server/data/repos/photoSubmissions";
import { contentDb, setContentDb } from "../../server/media/db";
import { LocalObjectStore } from "../../server/media/objectStore";
import { formatMigrateReport, migrateMedia, rollbackMigration } from "../../server/media/migrate";
import { MediaRepo } from "../../server/media/repo";
import { S3CompatibleStore } from "../../server/media/s3Store";
import { objectStore, openSealed, setObjectStore, storeKind } from "../../server/media/service";
import { AK, BUCKET, FakeS3, SK } from "../media/fakeS3";
import { mkPerson } from "./notify/helpers";

/** The migration tool (S-259) on made-up files in temporary folders. Nothing here touches a real data folder. */
let root = "";
const saved = { ...process.env };
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = (tag: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-" + tag), Buffer.from([0xff, 0xd9])]);
const ogg = (tag: string): Buffer => Buffer.concat([Buffer.from("OggS\0\x02"), Buffer.from("audio-" + tag.repeat(20))]);
const T0 = new Date("2026-12-01T10:00:00.000Z");

beforeEach(() => {
  resetDbForTests(); migrate();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-migrate-"));
  for (const [k, d] of [["CIVIC_MEDIA_DIR", "issues"], ["PHOTO_SUBMISSIONS_DIR", "photos"], ["CONSULT_AUDIO_DIR", "audio"], ["MEDIA_STORE_DIR", "store"]]) { process.env[k] = path.join(root, d); fs.mkdirSync(process.env[k]!, { recursive: true }); }
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const store = () => new LocalObjectStore(process.env.MEDIA_STORE_DIR!, "k");
const listed = async () => (await Promise.all(["private", "public"].map((p) => store().list(p)))).flat().map((o) => o.key);
const localFiles = (): string[] => ["CIVIC_MEDIA_DIR", "PHOTO_SUBMISSIONS_DIR", "CONSULT_AUDIO_DIR"].flatMap((k) => fs.readdirSync(process.env[k]!).filter((f) => f !== ".gitignore").map((f) => `${k}/${f}`)).sort();

/** Issue photos: two attached (one profile-like), one corrupted on disk, one missing, one unattached, one voice note. */
async function seed() {
  const p = await mkPerson();
  const mk = async (data: Buffer, mime: string, issue: string | null) => { const m = await storeMedia(p.id, data, mime, T0); if (issue) await new IssueMedia(issuesDb()).attach(m.id, issue); return m; };
  const a = await mk(jpeg("a"), "image/jpeg", "ISSUE-1");
  const b = await mk(jpeg("b"), "image/jpeg", "profile:keyed-marker");
  const corrupt = await mk(jpeg("c"), "image/jpeg", "ISSUE-2");
  const missing = await mk(jpeg("d"), "image/jpeg", "ISSUE-3");
  const loose = await mk(jpeg("e"), "image/jpeg", null);
  const voice = await mk(Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE"), Buffer.alloc(40)]), "audio/wav", "ISSUE-4");
  const file = (id: string) => path.join(process.env.CIVIC_MEDIA_DIR!, fs.readdirSync(process.env.CIVIC_MEDIA_DIR!).find((f) => f.startsWith(id))!);
  const bytes = fs.readFileSync(file(corrupt.id)); bytes[bytes.length - 3] ^= 0xff; fs.writeFileSync(file(corrupt.id), bytes);
  fs.rmSync(file(missing.id));

  const subs = new PhotoSubmissions(identityDb());
  const photo = async (n: number, data: Buffer, status: "approved" | "pending", sum = sha(data)) => {
    const id = `ph_${String(n).padStart(16, "0")}`;
    fs.writeFileSync(path.join(process.env.PHOTO_SUBMISSIONS_DIR!, `${id}.jpg`), data);
    await subs.insert({ id, created_at: `2026-11-27T10:00:0${n}.000Z`, state: "TG", ac_no: 5, year: 2023, candidate: "C", claimed_name: "N", relationship: "candidate", holder: "H", contact_enc: "enc", file: `${id}.jpg`, mime: "image/jpeg", bytes: data.length, sha256: sum });
    if (status === "approved") await subs.decide(id, "approved", "admin", null, "2026-11-28T10:00:00.000Z");
    return id;
  };
  const approved = await photo(1, jpeg("p1"), "approved");
  await photo(2, jpeg("p2"), "pending");
  await photo(3, jpeg("p3"), "approved", "0".repeat(64));

  const survey = getStore("survey");
  survey.exec("PRAGMA foreign_keys = OFF");
  const audioRow = (n: number, data: Buffer) => {
    const rel = `c1/${n}.ogg`; fs.mkdirSync(path.join(process.env.CONSULT_AUDIO_DIR!, "c1"), { recursive: true }); fs.writeFileSync(path.join(process.env.CONSULT_AUDIO_DIR!, rel), data);
    survey.prepare("INSERT INTO consultation_audio_files (id, consultation_id, clause_n, group_key, file_id, mime, bytes, sha256, path, uploader_pseudonym, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(`audio-row-${n}`, "c1", 1, "g", `f${n}`, "audio/ogg", data.length, sha(data), rel, "pseud-" + n, `2026-11-2${n}T10:00:00.000Z`);
    return `audio-row-${n}`;
  };
  const audio = audioRow(1, ogg("1"));
  return { a, b, corrupt, missing, loose, voice, approved, audio };
}

describe("migrating existing files into the object store (S-258 S-259) @E2E-397", () => {
  it("a dry run decrypts and checks everything and writes nothing", async () => {
    await seed();
    const before = localFiles();
    const r = await migrateMedia({ now: T0 });
    expect(r.mode).toBe("dry-run");
    expect(r.sources.issue_media).toMatchObject({ seen: 6, wouldMigrate: 2, migrated: 0, failed: 2, problems: { decrypt_failed: 1, missing_file: 1 }, skipped: { unattached_upload: 1, voice_note_has_no_purpose: 1 } });
    expect(r.sources.photo_submission).toMatchObject({ seen: 3, wouldMigrate: 1, failed: 1, problems: { hash_mismatch: 1 }, skipped: { not_approved: 1 } });
    expect(r.sources.consultation_audio).toMatchObject({ seen: 1, wouldMigrate: 1, failed: 0 });
    expect(r.verified).toBeNull();
    expect(await listed()).toEqual([]);
    expect(await new MediaRepo(await contentDb()).count()).toBe(0);
    expect(localFiles()).toEqual(before);
    expect(formatMigrateReport(r)).toContain("would migrate 2");
  });

  it("apply copies each good file once, checks it back, keeps retention and the local copies, and a second run changes nothing", async () => {
    const s = await seed();
    const before = localFiles();
    const r = await migrateMedia({ apply: true, now: T0 });
    expect([r.sources.issue_media!.migrated, r.sources.photo_submission!.migrated, r.sources.consultation_audio!.migrated]).toEqual([2, 1, 1]);
    expect(r.verified).toEqual({ checked: 4, mismatches: [] });
    expect(localFiles()).toEqual(before); // nothing deleted or changed locally

    const repo = new MediaRepo(await contentDb());
    const row = (await repo.get(s.a.id))!;
    expect(row).toMatchObject({ state: "ready", purpose: "issue_photo", owner_item: "ISSUE-1", source_ref: `issue_media:${s.a.id}`, object_key: `private/${s.a.id}` });
    expect(row.retention_until).toBe(s.a.retain_until);
    expect(row.owner_id).not.toBe("system:migration");
    const stored = fs.readFileSync(path.join(process.env.MEDIA_STORE_DIR!, "private", s.a.id));
    expect(stored.includes("scan-a")).toBe(false); // encrypted at rest
    expect(openSealed(stored, s.a.id).includes("scan-a")).toBe(true);
    expect((await repo.get(s.b.id))!.owner_item).toBeNull(); // the profile marker is not copied

    const photo = (await repo.migrated("photo_submission:"))[0];
    expect(photo).toMatchObject({ purpose: "public_photo", owner_item: s.approved, retention_until: null, owner_id: "system:migration" });
    expect(photo.object_key).toMatch(/^public\/[0-9a-f]{64}-[0-9a-f]{32}\.jpg$/);
    expect((await repo.migrated("consultation_audio:"))[0]).toMatchObject({ purpose: "consultation_audio", content_type: "audio/ogg", owner_id: "pseud-1", owner_item: s.audio });
    const audioStored = fs.readFileSync(path.join(process.env.MEDIA_STORE_DIR!, (await repo.migrated("consultation_audio:"))[0].object_key!));
    expect(audioStored.includes("audio-")).toBe(false); // the plain local file is encrypted in the store

    const again = await migrateMedia({ apply: true, now: T0 });
    expect([again.sources.issue_media!.migrated, again.sources.issue_media!.alreadyDone, again.sources.photo_submission!.alreadyDone, again.sources.consultation_audio!.alreadyDone]).toEqual([0, 2, 1, 1]);
    expect(await repo.count()).toBe(4);
    expect(await listed()).toHaveLength(4);
  });

  it("rows past their retention date are not copied; a changed source is reported, not silently re-copied; --limit stops early", async () => {
    const s = await seed();
    const late = await migrateMedia({ apply: true, now: new Date(Date.parse(s.a.retain_until) + 1000), sources: ["issue_media"] });
    expect(late.sources.issue_media).toMatchObject({ migrated: 0, skipped: { past_retention: 4, unattached_upload: 1, voice_note_has_no_purpose: 1 } });
    const few = await migrateMedia({ apply: true, now: T0, sources: ["photo_submission"], limit: 1 });
    expect(few.sources.photo_submission).toMatchObject({ seen: 1, migrated: 1 });
    const file = path.join(process.env.PHOTO_SUBMISSIONS_DIR!, `${s.approved}.jpg`);
    fs.writeFileSync(file, Buffer.concat([jpeg("p1"), Buffer.alloc(2)]));
    const changed = await migrateMedia({ apply: true, now: T0, sources: ["photo_submission"] });
    expect(changed.sources.photo_submission!.problems).toMatchObject({ size_mismatch: 1 });
  });

  it("a copy that does not read back the same is removed and reported; a store failure leaves no row", async () => {
    await seed();
    const real = store();
    const bad = Object.assign(Object.create(real), { get: async () => Buffer.from("something else") }) as LocalObjectStore;
    const r = await migrateMedia({ apply: true, now: T0, sources: ["consultation_audio"], store: bad });
    expect(r.sources.consultation_audio).toMatchObject({ migrated: 0, failed: 1, problems: { copy_not_verified: 1 } });
    expect(await listed()).toEqual([]);
    expect(await new MediaRepo(await contentDb()).count()).toBe(0);
  });

  it("rollback removes only what was copied and leaves every local file", async () => {
    await seed();
    const before = localFiles();
    await migrateMedia({ apply: true, now: T0 });
    expect(await rollbackMigration({ sources: ["consultation_audio"] })).toEqual({ removed: 1, failed: 0 });
    expect(await new MediaRepo(await contentDb()).count()).toBe(3);
    expect(await rollbackMigration()).toEqual({ removed: 3, failed: 0 });
    expect(await listed()).toEqual([]);
    expect(await new MediaRepo(await contentDb()).count()).toBe(0);
    expect(localFiles()).toEqual(before);
    const r = await migrateMedia({ apply: true, now: T0 }); // and it can be run again
    expect(r.verified!.checked).toBe(4);
  });
});

describe("migrating into an S3-compatible bucket (S-258 S-259) @E2E-436", () => {
  let fake: FakeS3;
  beforeEach(async () => { fake = new FakeS3(); await fake.start(); });
  afterEach(async () => { setObjectStore(null); await fake.stop(); });
  const cfg = () => ({ bucket: BUCKET, accessKey: AK, secret: SK, endpoint: `http://127.0.0.1:${fake.port}`, region: "auto", timeoutMs: 2000 });

  it("copies into the bucket with every request signed, stores private files encrypted, verifies by reading back, and rolls back", async () => {
    const s = await seed();
    const r = await migrateMedia({ apply: true, now: T0, store: new S3CompatibleStore(cfg()) });
    expect([r.sources.issue_media!.migrated, r.sources.photo_submission!.migrated, r.sources.consultation_audio!.migrated]).toEqual([2, 1, 1]);
    expect(r.verified).toEqual({ checked: 4, mismatches: [] });
    expect(fake.authFailures).toBe(0);
    expect(fake.objects.size).toBe(4);
    expect(fake.objects.get(`private/${s.a.id}`)!.data.includes("scan-a")).toBe(false); // encrypted at rest in the bucket
    expect(openSealed(fake.objects.get(`private/${s.a.id}`)!.data, s.a.id).includes("scan-a")).toBe(true);
    const again = await migrateMedia({ apply: true, now: T0, store: new S3CompatibleStore(cfg()) });
    expect([again.sources.issue_media!.migrated, again.sources.issue_media!.alreadyDone]).toEqual([0, 2]);
    expect(fake.objects.size).toBe(4);
    const back = await rollbackMigration({ store: new S3CompatibleStore(cfg()) });
    expect(back).toEqual({ removed: 4, failed: 0 });
    expect(fake.objects.size).toBe(0);
    expect(await new MediaRepo(await contentDb()).count()).toBe(0);
  });

  it("MEDIA_S3_BUCKET alone selects the bucket for the tools, so a migration can never fall back to the local folder", async () => {
    expect(storeKind()).toBe("local");
    Object.assign(process.env, { MEDIA_S3_BUCKET: BUCKET, MEDIA_S3_ACCESS_KEY: AK, MEDIA_S3_SECRET: SK, MEDIA_S3_ENDPOINT: `http://127.0.0.1:${fake.port}` });
    expect(storeKind()).toBe("s3");
    expect(objectStore().kind).toBe("s3");
    await seed();
    const r = await migrateMedia({ apply: true, now: T0 }); // no store option: the one the environment selects
    expect(r.verified).toEqual({ checked: 4, mismatches: [] });
    expect(fake.objects.size).toBe(4);
    expect(await listed()).toEqual([]); // nothing went to the local folder
    delete process.env.MEDIA_S3_SECRET; // a half-set configuration is an error naming the variable, not a silent local copy
    expect(() => storeKind()).toThrow("MEDIA_S3_SECRET is missing");
  });
});
