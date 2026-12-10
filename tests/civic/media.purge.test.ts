import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { defaultJobs } from "../../server/civic/jobs";
import { contentDb, setContentDb } from "../../server/media/db";
import { LocalObjectStore } from "../../server/media/objectStore";
import { recoveryWindowDays, purgeMediaNow, runMediaPurge } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { completeUpload, createUpload, deleteMedia, quarantineKey, readableRow, receiveUpload, type Actor } from "../../server/media/service";
import { mkPerson } from "./notify/helpers";

/** Retention, soft and hard delete, takedown purge and the orphan sweeper (S-262). Made-up files, a temporary folder, time passed as an argument. */
let dir = "";
const saved = { ...process.env };
const T0 = new Date("2026-12-01T10:00:00.000Z");
const plus = (ms: number) => new Date(T0.getTime() + ms);
const H = 3_600_000, D = 24 * H;

beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-purge-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved }; });

const store = () => new LocalObjectStore(dir, "x");
const files = (): string[] => {
  const walk = (d: string): string[] => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [];
  return walk(dir).filter((f) => !f.endsWith(".gitignore")).map((f) => path.relative(dir, f).replace(/\\/g, "/")).sort();
};
const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-data"), Buffer.from([0xff, 0xd9])]);
const png = (): Buffer => Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\x1a\n", "latin1"), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(17), Buffer.from([0, 0, 0, 0]), Buffer.from("IEND"), Buffer.alloc(4)]);
const person = async (admin = false): Promise<Actor & { token: string }> => {
  const p = await mkPerson();
  return { id: p.id, token: p.token, isAdmin: admin, isReviewer: admin };
};

async function start(a: Actor, file: Buffer, purpose: string, type: string, now: Date) {
  const t = await createUpload(a, { purpose, filename: "f", content_type: type, size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") }, now);
  return { id: t.upload_id, send: () => receiveUpload({ key: quarantineKey(t.upload_id), method: "PUT", exp: 0, size: file.length, type }, file, type, now) };
}
async function ready(a: Actor, file: Buffer, purpose: string, type: string, now: Date): Promise<string> {
  const u = await start(a, file, purpose, type, now);
  await u.send();
  await completeUpload(a.id, u.id, now);
  return u.id;
}
const repo = async () => new MediaRepo(await contentDb());

describe("media retention and purge (S-262) @E2E-396", () => {
  it("a citizen's photo is retired when its retention date passes and is gone at once, with no recovery window", async () => {
    const me = await person();
    const id = await ready(me, jpeg(), "issue_photo", "image/jpeg", T0);
    expect(files()).toEqual([`private/${id}`]);
    const row = (await (await repo()).get(id))!;
    expect(Date.parse(row.retention_until!)).toBe(T0.getTime() + 180 * D);
    expect(await runMediaPurge(plus(179 * D))).toMatchObject({ retired: 0, recovered: 0 });
    expect(files()).toEqual([`private/${id}`]);
    expect(await runMediaPurge(plus(181 * D))).toMatchObject({ retired: 1, recovered: 1, failed: 0 });
    expect(files()).toEqual([]);
    expect(await (await repo()).get(id)).toBeUndefined();
    expect(await runMediaPurge(plus(182 * D))).toEqual({ retired: 0, unattached: 0, recovered: 0, orphans: 0, orphansHeld: 0, failed: 0 });
  });

  it("the owner's delete takes effect for reading at once and for the bytes at the next run", async () => {
    const me = await person();
    const id = await ready(me, jpeg(), "issue_photo", "image/jpeg", T0);
    await deleteMedia(me, id, plus(H));
    await expect(readableRow(id)).rejects.toMatchObject({ status: 404 });
    expect(files()).toEqual([`private/${id}`]);
    expect((await runMediaPurge(plus(2 * H))).recovered).toBe(1);
    expect(files()).toEqual([]);
  });

  it("an upload that never became ready is purged after the unattached window, and a rejected one with it", async () => {
    const me = await person();
    const waiting = await start(me, jpeg(), "issue_photo", "image/jpeg", T0);
    await waiting.send();
    const never = await start(me, jpeg(), "issue_photo", "image/jpeg", T0); // ticket only, no file
    const bad = await start(me, jpeg(), "issue_photo", "image/jpeg", T0);
    await receiveUpload({ key: quarantineKey(bad.id), method: "PUT", exp: 0, size: jpeg().length, type: "image/jpeg" }, jpeg(), "image/jpeg", T0);
    await (await repo()).claimScan(bad.id); await (await repo()).reject(bad.id, "scan_rejected", T0.toISOString());
    expect(await runMediaPurge(plus(23 * H), { store: store() })).toMatchObject({ unattached: 0 });
    expect(files()).toEqual([`quarantine/${bad.id}`, `quarantine/${waiting.id}`].sort());
    expect(await runMediaPurge(plus(25 * H))).toMatchObject({ unattached: 3, failed: 0 });
    expect(files()).toEqual([]);
    expect(await (await repo()).count()).toBe(0);
    expect(never.id).toBeTruthy();
  });

  it("published material taken down by an administrator is kept for the recovery window, then removed; a takedown purge is immediate", async () => {
    const admin = await person(true);
    const a = await ready(admin, png(), "source_logo", "image/png", T0);
    const b = await ready(admin, png(), "source_logo", "image/png", T0);
    expect(recoveryWindowDays("source_logo")).toBe(7);
    expect(recoveryWindowDays("issue_photo")).toBe(0);
    expect(files().filter((f) => f.startsWith("public/"))).toHaveLength(2);
    await deleteMedia(admin, a, plus(D));
    await deleteMedia(admin, b, plus(D));
    expect(await runMediaPurge(plus(7 * D))).toMatchObject({ recovered: 0 }); // 6 days after the takedown
    expect(files().filter((f) => f.startsWith("public/"))).toHaveLength(2);
    expect(await purgeMediaNow(b, admin.id)).toBe(true);
    expect(await purgeMediaNow(b, admin.id)).toBe(false);
    expect(files().filter((f) => f.startsWith("public/"))).toHaveLength(1);
    expect(await runMediaPurge(plus(8 * D))).toMatchObject({ recovered: 1 });
    expect(files()).toEqual([]);
    process.env.MEDIA_RECOVERY_DAYS = "0";
    const c = await ready(admin, png(), "source_logo", "image/png", T0);
    await deleteMedia(admin, c, plus(D));
    expect((await runMediaPurge(plus(D))).recovered).toBe(1);
  });

  it("the sweeper removes objects no row refers to, keeps everything a row refers to, and holds back when the table is empty", async () => {
    const me = await person(), admin = await person(true);
    const now0 = new Date();
    const keep = await ready(me, jpeg(), "issue_photo", "image/jpeg", now0);
    const logo = await ready(admin, png(), "source_logo", "image/png", now0);
    await store().put("private/stray", Buffer.from("x")); await store().put("public/stray.png", Buffer.from("y")); await store().put("quarantine/stray2", Buffer.from("z"));
    const before = files();
    expect(await runMediaPurge(now0)).toMatchObject({ orphans: 0 }); // too young to be sure
    expect(files()).toEqual(before);
    expect(await runMediaPurge(new Date(now0.getTime() + 2 * D))).toMatchObject({ orphans: 3, orphansHeld: 0 });
    const left = files();
    expect(left).toHaveLength(2);
    expect(left).toContain(`private/${keep}`);
    expect(left.some((f) => f.includes(logo))).toBe(true);
  });

  it("with an empty table, leftovers are reported and left alone", async () => {
    const { SqliteDb } = await import("../../server/data");
    const { migrateContent } = await import("../../server/media/db");
    const db = SqliteDb.open(":memory:"); await migrateContent(db);
    await store().put("private/abc", Buffer.from("x"));
    const r = await runMediaPurge(new Date(Date.now() + 5 * D), { repo: new MediaRepo(db) });
    expect(r).toMatchObject({ orphans: 0, orphansHeld: 1 });
    expect(files()).toEqual(["private/abc"]);
    await db.close();
  });

  it("the purge is a registered job that does nothing, and creates nothing, when uploads are off and no content database exists", async () => {
    const job = defaultJobs().find((j) => j.name === "mediaPurge")!;
    expect(job.intervalMs).toBe(H);
    process.env.MEDIA_UPLOADS_ENABLED = "0";
    expect(await job.run(T0)).toEqual({ skipped: true });
    process.env.MEDIA_UPLOADS_ENABLED = "1";
    expect(await job.run(T0)).toMatchObject({ retired: 0 });
  });
});
