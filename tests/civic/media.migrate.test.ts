import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { storeMedia } from "../../server/civic/issues/media";
import { IssueMedia } from "../../server/data/repos/issueMedia";
import { issuesDb } from "../../server/civic/core/asyncBridge";
import { PhotoSubmissions } from "../../server/data/repos/photoSubmissions";
import { contentDb, setContentDb } from "../../server/media/db";
import { LocalObjectStore } from "../../server/media/objectStore";
import { formatMigrateReport, migrateMedia, rollbackMigration } from "../../server/media/migrate";
import { MediaRepo } from "../../server/media/repo";
import { OWNER_PURGE_LIMIT, purgeOwnerRemoved, resetOwnerPurgeHolds } from "../../server/media/owners";
import { auditDb } from "../../server/civic/core/asyncBridge";
import { removeProfilePhotoAsync, setProfilePhotoAsync } from "../../server/civic/issues/media";
import { surveyDb } from "../../server/civic/core/asyncBridge";
import { ConsultationStore } from "../../server/data/repos/consultations";
import { defaultJobs } from "../../server/civic/jobs";
import "../../server/media/erasure";
import { openSealed } from "../../server/media/service";
import { mkPerson } from "./notify/helpers";
import { ON_MYSQL } from "./mysqlapp/tables";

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

  // the audio rows stand alone here (no consultation behind them), so the foreign key check is off while they are written
  if (!ON_MYSQL) await surveyDb().exec("PRAGMA foreign_keys = OFF");
  const audioRow = async (n: number, data: Buffer) => {
    const rel = `c1/${n}.ogg`; fs.mkdirSync(path.join(process.env.CONSULT_AUDIO_DIR!, "c1"), { recursive: true }); fs.writeFileSync(path.join(process.env.CONSULT_AUDIO_DIR!, rel), data);
    await surveyDb().tx(async (t) => {
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 0");
      await t.run("INSERT INTO consultation_audio_files (id, consultation_id, clause_n, group_key, file_id, mime, bytes, sha256, path, uploader_pseudonym, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [`audio-row-${n}`, "c1", 1, "g", `f${n}`, "audio/ogg", data.length, sha(data), rel, "pseud-" + n, `2026-11-2${n}T10:00:00.000Z`]);
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 1");
    });
    return `audio-row-${n}`;
  };
  const audio = await audioRow(1, ogg("1"));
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
    expect(photo.object_key).toMatch(/^private\/[0-9a-f]{32}$/); // submitted photos stay private (D5)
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
    expect(await rollbackMigration({ sources: ["consultation_audio"] })).toEqual({ removed: 1, failed: 0, kept: 0 });
    expect(await new MediaRepo(await contentDb()).count()).toBe(3);
    expect(await rollbackMigration()).toEqual({ removed: 3, failed: 0, kept: 0 });
    expect(await listed()).toEqual([]);
    expect(await new MediaRepo(await contentDb()).count()).toBe(0);
    expect(localFiles()).toEqual(before);
    const r = await migrateMedia({ apply: true, now: T0 }); // and it can be run again
    expect(r.verified!.checked).toBe(4);
  });
});

/** The owning rows point at their copies, and a removed row takes its copy with it (S-262). */
describe("copies and their owning rows @E2E-396", () => {
  beforeEach(() => { process.env.MEDIA_UPLOADS_ENABLED = "1"; resetOwnerPurgeHolds(); }); // the job looks at the content database only when there is one
  const link = async (table: string, id: string) => {
    const db = table === "photo_submissions" ? identityDb() : surveyDb();
    return (await db.get<{ media_id: string | null }>(`SELECT media_id FROM ${table} WHERE id = ?`, [id]))!.media_id;
  };
  const repo = async () => new MediaRepo(await contentDb());

  it("apply sets media_id on the submission and the recording (also for earlier copies); a dry run and rollback leave none", async () => {
    const s = await seed();
    await migrateMedia({ now: T0 });
    expect(await link("photo_submissions", s.approved)).toBeNull();
    await migrateMedia({ apply: true, now: T0 });
    const photo = (await (await repo()).migrated("photo_submission:"))[0].id;
    const audio = (await (await repo()).migrated("consultation_audio:"))[0].id;
    expect([await link("photo_submissions", s.approved), await link("consultation_audio_files", s.audio)]).toEqual([photo, audio]);
    await identityDb().run("UPDATE photo_submissions SET media_id = NULL");
    await migrateMedia({ apply: true, now: T0 });
    expect(await link("photo_submissions", s.approved)).toBe(photo);
    await rollbackMigration();
    expect([await link("photo_submissions", s.approved), await link("consultation_audio_files", s.audio)]).toEqual([null, null]);
  });

  it("nothing is removed while the rows are there; a replaced recording, a rejected submission and a removed profile photo lose their copies", async () => {
    const s = await seed();
    const person = await mkPerson();
    const mine = await storeMedia(person.id, jpeg("me"), "image/jpeg", T0);
    await setProfilePhotoAsync(person.id, mine.id);
    await migrateMedia({ apply: true, now: T0 });
    expect(await purgeOwnerRemoved(T0)).toEqual({ purged: 0, held: 0, failed: 0 });
    const r = await repo();
    expect(await r.count()).toBe(5);

    const audio = new ConsultationStore(surveyDb());
    const old = (await audio.audioFile("c1", "f1"))!;
    await surveyDb().tx(async (t) => { // no consultation behind these rows, as in seed()
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 0");
      await new ConsultationStore(t).replaceAudioFile({ ...old, id: "audio-row-new", media_id: null });
      if (ON_MYSQL) await t.exec("SET FOREIGN_KEY_CHECKS = 1");
    });
    await identityDb().run("UPDATE photo_submissions SET status = 'rejected' WHERE id = ?", [s.approved]);
    expect(await removeProfilePhotoAsync(person.id)).toBe(true);

    const job = defaultJobs().find((j) => j.name === "mediaErasedPurge")!;
    expect(await job.run(T0)).toMatchObject({ ownerRemoved: { purged: 3, held: 0, failed: 0 } });
    expect(await r.count()).toBe(2);
    expect(await r.get(mine.id)).toBeUndefined();
    expect((await r.get(s.a.id))!.state).toBe("ready");
    expect(await listed()).toHaveLength(2);
    expect(await link("photo_submissions", s.approved)).toBeNull();
    expect(await purgeOwnerRemoved(T0)).toEqual({ purged: 0, held: 0, failed: 0 });
  });

  /** Copies whose owning rows do not exist. */
  async function orphanCopies(source: string, n: number, from = 0): Promise<void> {
    const r = await repo();
    for (let i = from; i < from + n; i++) {
      const id = crypto.createHash("md5").update(`${source}${i}`).digest("hex");
      await r.insertMigrated({ id, owner_id: "p", purpose: "issue_photo", content_type: "image/jpeg", size_bytes: 1, sha256: "0".repeat(64), owner_item: null, object_key: `private/${id}`, created_at: T0.toISOString(), completed_at: T0.toISOString(), retention_until: null, source_ref: `${source}:${id}` });
    }
  }
  const holdEntries = async () => (await auditDb().all("SELECT seq FROM audit_log WHERE action = 'media.purge'")).length;

  it("an empty owner table (a wrong or older database) removes nothing, override or not", async () => {
    for (const source of ["issue_media", "photo_submission", "consultation_audio"]) await orphanCopies(source, 2);
    process.env.PP_MEDIA_OWNER_PURGE_ALLOW = "issue_media,photo_submission,consultation_audio";
    expect(await purgeOwnerRemoved(T0)).toEqual({ purged: 0, held: 6, failed: 0 });
    expect(await (await repo()).count()).toBe(6);
  });

  it("an owner table that cannot be read removes nothing of its source", async () => {
    await orphanCopies("photo_submission", 2);
    await identityDb().run("ALTER TABLE photo_submissions RENAME TO photo_submissions_gone");
    expect(await purgeOwnerRemoved(T0)).toEqual({ purged: 0, held: 0, failed: 1 });
    expect(await (await repo()).count()).toBe(2);
  });

  it("an implausible number of missing rows removes nothing, is audited when it changes, and goes only with the operator's override", async () => {
    await storeMedia((await mkPerson()).id, jpeg("real"), "image/jpeg", T0); // the owner table is not empty
    await orphanCopies("issue_media", OWNER_PURGE_LIMIT + 1);
    const held = { purged: 0, held: OWNER_PURGE_LIMIT + 1, failed: 0 };
    expect(await purgeOwnerRemoved(T0)).toEqual(held);
    expect(await purgeOwnerRemoved(T0)).toEqual(held);
    expect(await holdEntries()).toBe(1);
    await orphanCopies("issue_media", 1, OWNER_PURGE_LIMIT + 1);
    expect(await purgeOwnerRemoved(T0)).toEqual({ ...held, held: OWNER_PURGE_LIMIT + 2 });
    expect(await holdEntries()).toBe(2);

    process.env.PP_MEDIA_OWNER_PURGE_ALLOW = "photo_submission"; // another source: no effect
    expect((await purgeOwnerRemoved(T0)).purged).toBe(0);
    process.env.PP_MEDIA_OWNER_PURGE_ALLOW = "issue_media";
    expect(await purgeOwnerRemoved(T0)).toEqual({ purged: OWNER_PURGE_LIMIT + 2, held: 0, failed: 0 });
    expect(await (await repo()).count()).toBe(0);
  });
});
