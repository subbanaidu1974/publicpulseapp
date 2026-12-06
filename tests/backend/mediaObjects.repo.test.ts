import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { migrateContent } from "../../server/media/db";
import { LibraryRepo, MediaRepo, type NewMediaObject } from "../../server/media/repo";

/** Media objects in the content database (S-258). Runs on SQLite and, when MYSQL_TEST_URL is set, MySQL 8.4. */
const at = (n: number): string => `2026-12-05T10:${String(n).padStart(2, "0")}:00.000Z`;
const obj = (id: string, o: Partial<NewMediaObject> = {}): NewMediaObject => ({ id, owner_id: "o".repeat(64), purpose: "issue_photo", content_type: "image/jpeg", size_bytes: 1234, sha256: "a".repeat(64), owner_item: null, created_at: at(0), upload_expires_at: at(10), ...o });

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`media objects repository on ${label} @E2E-395`, { timeout: 60_000 }, () => {
    it("migrates once and again without change; a new object is pending with numbers as numbers; a duplicate id and an unknown state are refused", async () => {
      const { db, done } = await make();
      try {
        expect((await migrateContent(db)).applied).toContain("media_001_objects");
        expect((await migrateContent(db)).applied).toEqual([]);
        const r = new MediaRepo(db);
        await r.insert(obj("m1", { size_bytes: 3_000_000_000 }));
        const row = (await r.get("m1"))!;
        expect(row).toMatchObject({ state: "pending", size_bytes: 3_000_000_000, stored_bytes: null, put_at: null, object_key: null });
        expect(await r.get("nope")).toBeUndefined();
        await expect(r.insert(obj("m1"))).rejects.toMatchObject({ kind: "unique" });
        await expect(db.run("UPDATE media_object SET state = 'open' WHERE id = 'm1'")).rejects.toBeDefined();
      } finally { await done(); }
    });
    it("an upload URL is spent exactly once, even by two callers at the same time, and not after it expires", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db);
        await r.insert(obj("m1")); await r.insert(obj("m2"));
        expect((await Promise.all([r.claimPut("m1", at(1)), r.claimPut("m1", at(1))])).sort()).toEqual([false, true]);
        await r.releasePut("m1");
        expect(await r.claimPut("m1", at(2))).toBe(true);
        expect(await r.claimPut("m2", at(10))).toBe(false);
        expect(await r.claimPut("m2", at(11))).toBe(false);
      } finally { await done(); }
    });
    it("scan, ready, reject and delete only move a row from the right state", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db);
        await r.insert(obj("m1"));
        const ready = { object_key: "private/m1", stored_bytes: 1000, stored_sha256: "b".repeat(64), completed_at: at(3), retention_until: at(30) };
        expect(await r.claimScan("m1")).toBe(false); // no file yet
        await r.claimPut("m1", at(1));
        expect(await r.ready("m1", ready)).toBe(false); // not scanning
        expect(await r.claimScan("m1")).toBe(true);
        expect(await r.claimScan("m1")).toBe(false);
        await r.backToPending("m1");
        expect((await r.get("m1"))!.state).toBe("pending");
        await r.claimScan("m1");
        expect(await r.ready("m1", ready)).toBe(true);
        expect(await r.get("m1")).toMatchObject({ state: "ready", stored_bytes: 1000, retention_until: at(30) });
        await r.reject("m1", "late", at(4));
        expect((await r.get("m1"))!.state).toBe("ready");
        expect(await r.softDelete("m1", at(5))).toBe(true);
        expect(await r.softDelete("m1", at(6))).toBe(false);
        expect(await r.get("m1")).toMatchObject({ state: "deleted", deleted_at: at(5) });
        await r.insert(obj("m2")); await r.claimPut("m2", at(1)); await r.claimScan("m2"); await r.reject("m2", "hash_mismatch", at(2));
        expect(await r.get("m2")).toMatchObject({ state: "rejected", reject_reason: "hash_mismatch" });
      } finally { await done(); }
    });
    it("the purge queries find expired, unattached and deleted rows, look keys up, and remove a row with its variants @E2E-396", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db);
        const ready = async (id: string, retention: string | null) => { await r.insert(obj(id)); await r.claimPut(id, at(1)); await r.claimScan(id); await r.ready(id, { object_key: "private/" + id, stored_bytes: 5, stored_sha256: "d".repeat(64), completed_at: at(2), retention_until: retention }); };
        await ready("e1", at(20)); await ready("e2", at(40)); await ready("e3", null);
        expect((await r.expiredReady(at(30), 10)).map((x) => x.id)).toEqual(["e1"]);
        expect((await r.expiredReady(at(59), 1)).map((x) => x.id)).toEqual(["e1"]);
        await r.insert(obj("p1", { created_at: at(5) })); await r.insert(obj("p2", { created_at: at(15) }));
        expect((await r.unattached(at(10), 10)).map((x) => x.id)).toEqual(["p1"]);
        await r.softDelete("e2", at(8)); await r.softDelete("e3", at(7));
        expect((await r.deleted(10)).map((x) => x.id)).toEqual(["e3", "e2"]);
        await r.addVariant({ media_id: "e2", variant: "poster", object_key: "public/poster-e2.jpg", content_type: "image/jpeg", width: null, height: null, size_bytes: 3, sha256: "e".repeat(64) });
        expect([await r.keyKnown("private/e1"), await r.keyKnown("public/poster-e2.jpg"), await r.keyKnown("private/zz")]).toEqual([true, true, false]);
        expect(await r.count()).toBe(5);
        await r.hardDelete("e2");
        expect([await r.get("e2"), (await r.variants("e2")).length, await r.keyKnown("public/poster-e2.jpg"), await r.count()]).toEqual([undefined, 0, false, 4]);
      } finally { await done(); }
    });
    it("library links: one file per item, paging newest first, the processing state is checked, and removing the object removes its link @E2E-399", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db), l = new LibraryRepo(db);
        const vid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
        for (const n of [1, 2, 3]) { await r.insert(obj("m" + n)); await l.link({ video_id: vid(n), media_id: "m" + n, replaces: n === 3 ? vid(1) : null, created_at: at(n === 3 ? 2 : n) }); }
        await expect(l.link({ video_id: vid(4), media_id: "m1", replaces: null, created_at: at(9) })).rejects.toMatchObject({ kind: "unique" });
        expect(await l.byMedia("m2")).toMatchObject({ video_id: vid(2), transcode_state: "queued", transcode_error: null, replaces: null });
        expect(await l.byVideo("nope")).toBeUndefined();
        const first = await l.list(2, null);
        expect(first.map((x) => x.video_id)).toEqual([vid(3), vid(2)]); // same time: the larger id first
        expect(first[0]).toMatchObject({ media_state: "pending", size_bytes: 1234, content_type: "image/jpeg", replaces: vid(1) });
        expect((await l.list(2, { created_at: first[1].created_at, video_id: first[1].video_id })).map((x) => x.video_id)).toEqual([vid(1)]);
        expect(await l.setTranscode(vid(1), "failed", "no encoder")).toBe(true);
        expect(await l.setTranscode("nope", "ready", null)).toBe(false);
        expect(await l.byVideo(vid(1))).toMatchObject({ transcode_state: "failed", transcode_error: "no encoder" });
        await expect(db.run("UPDATE media_library_video SET transcode_state = 'weird' WHERE video_id = ?", [vid(1)])).rejects.toBeDefined();
        await r.hardDelete("m1");
        expect(await l.byVideo(vid(1))).toBeUndefined();
      } finally { await done(); }
    });
    it("the processing queue: only ready files are queued, one caller claims a video, a failure goes back until the attempts run out, and a dead run is requeued @E2E-399", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db), l = new LibraryRepo(db);
        const vid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
        const ready = async (id: string) => { await r.insert(obj(id)); await r.claimPut(id, at(1)); await r.claimScan(id); await r.ready(id, { object_key: "private/" + id, stored_bytes: 5, stored_sha256: "d".repeat(64), completed_at: at(2), retention_until: null }); };
        await ready("m1"); await ready("m2"); await r.insert(obj("m3"));
        for (const n of [1, 2, 3]) await l.link({ video_id: vid(n), media_id: "m" + n, replaces: null, created_at: at(n) });
        expect((await l.queued(10)).map((x) => x.video_id)).toEqual([vid(1), vid(2)]); // m3 is not ready yet
        expect((await Promise.all([l.claimTranscode(vid(1), at(5)), l.claimTranscode(vid(1), at(5))])).sort()).toEqual([false, true]);
        expect(await l.byVideo(vid(1))).toMatchObject({ transcode_state: "running", transcode_attempts: 1, transcode_started_at: at(5) });
        expect((await l.queued(10)).map((x) => x.video_id)).toEqual([vid(2)]);
        await l.finishTranscode(vid(1), { ok: false, error: "boom", maxAttempts: 2 });
        expect(await l.byVideo(vid(1))).toMatchObject({ transcode_state: "queued", transcode_error: "boom" });
        await l.claimTranscode(vid(1), at(6));
        await l.finishTranscode(vid(1), { ok: false, error: "boom again", maxAttempts: 2 });
        expect(await l.byVideo(vid(1))).toMatchObject({ transcode_state: "failed", transcode_attempts: 2, transcode_error: "boom again" });
        await l.finishTranscode(vid(1), { ok: true }); // not running: nothing changes
        expect((await l.byVideo(vid(1)))!.transcode_state).toBe("failed");
        await l.claimTranscode(vid(2), at(7));
        expect(await l.requeueStale(at(7), 3)).toBe(0);
        expect(await l.requeueStale(at(8), 3)).toBe(1);
        expect(await l.byVideo(vid(2))).toMatchObject({ transcode_state: "queued", transcode_error: "the run did not finish" });
        await l.claimTranscode(vid(2), at(9));
        await l.finishTranscode(vid(2), { ok: true });
        expect(await l.byVideo(vid(2))).toMatchObject({ transcode_state: "ready", transcode_error: null });
      } finally { await done(); }
    });
    it("erasing owners unlinks and soft-deletes their objects only, again and again without change, and lists them for the purge @E2E-396", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db);
        await r.insert(obj("m1", { owner_id: "a".repeat(64) })); await r.insert(obj("m2", { owner_id: "b".repeat(64) })); await r.insert(obj("m3", { owner_id: "c".repeat(64) }));
        await r.softDelete("m2", at(1));
        expect(await r.eraseOwners(["a".repeat(64), "b".repeat(64), "z".repeat(64)], at(5))).toBe(2);
        expect(await r.get("m1")).toMatchObject({ owner_id: "erased", state: "deleted", deleted_at: at(5) });
        expect(await r.get("m2")).toMatchObject({ owner_id: "erased", state: "deleted", deleted_at: at(1) }); // an earlier deletion date is kept
        expect(await r.get("m3")).toMatchObject({ owner_id: "c".repeat(64), state: "pending" });
        expect(await r.eraseOwners(["a".repeat(64), "b".repeat(64)], at(9))).toBe(0);
        expect((await r.erased(10)).map((x) => x.id)).toEqual(["m2", "m1"]);
        expect(await r.eraseOwners([], at(9))).toBe(0);
        const many = Array.from({ length: 1200 }, (_, i) => `p${i}`);
        expect(await r.eraseOwners(many, at(9))).toBe(0); // more than one chunk
      } finally { await done(); }
    });
    it("a variant is stored once per name and replaced on the same name", async () => {
      const { db, done } = await make();
      try {
        await migrateContent(db);
        const r = new MediaRepo(db);
        const v = { media_id: "m1", variant: "poster", object_key: "public/x", content_type: "image/jpeg", width: 640, height: null, size_bytes: 10, sha256: "c".repeat(64) };
        await r.addVariant(v);
        await r.addVariant({ ...v, size_bytes: 20 });
        await r.addVariant({ ...v, variant: "360p" });
        expect((await r.variants("m1")).map((x) => [x.variant, x.size_bytes, x.width, x.height])).toEqual([["360p", 10, 640, null], ["poster", 20, 640, null]]);
        expect(await r.variants("m2")).toEqual([]);
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => { const db = SqliteDb.open(":memory:"); return { db, done: () => db.close() }; });

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev5_" + crypto.randomBytes(5).toString("hex");
    const base = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: base.host, port: base.port, user: base.user, password: base.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
