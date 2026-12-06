import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { migrateContent } from "../../server/media/db";
import { contentDrill, createContentBackup, latestContentBackup, POOL, readContentManifest, restoreContentBackup, verifyContentBackup } from "../../server/media/backup";
import { LocalObjectStore } from "../../server/media/objectStore";
import { remove } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { mysqlTools, parseLogin, readSet, restoreDatabase } from "../../server/shared/mysqlBackup";
import { createDatabaseOn, openServer } from "../../server/shared/mysqlDrill";

/** Backup, verify, restore and drill of the media content store (S-258, S-262 wave 2). All files are made up here. */
const KEY = crypto.randomBytes(32), OTHER = crypto.randomBytes(32);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const at = (n: number) => new Date(Date.UTC(2026, 11, 5, 10, n, 0));
let tmp = "";
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-mbk-")); });
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface World { db: Db; store: LocalObjectStore; repo: MediaRepo; storeDir: string; dir: string; close: () => Promise<void> }
async function world(mk?: () => Promise<{ db: Db; close: () => Promise<void> }>): Promise<World> {
  const storeDir = path.join(tmp, "store"), dir = path.join(tmp, "backups");
  const made = mk ? await mk() : { db: SqliteDb.open(path.join(tmp, "content.db")), close: async () => undefined };
  await migrateContent(made.db);
  return { db: made.db, store: new LocalObjectStore(storeDir, "secret"), repo: new MediaRepo(made.db), storeDir, dir, close: async () => { await made.db.close().catch(() => undefined); await made.close(); } };
}
let n = 0;
/** A ready object: its bytes in the store and its row in the database. */
async function add(w: World, purpose: "public_photo" | "issue_photo" | "video", text: string, owner = "o".repeat(64)): Promise<{ id: string; key: string; bytes: Buffer }> {
  const id = crypto.createHash("md5").update(String(++n)).digest("hex"), bytes = Buffer.from(text);
  const key = purpose === "public_photo" ? `public/${sha(bytes)}-${id}.jpg` : `private/${id}`;
  await w.store.put(key, bytes);
  await w.repo.insertMigrated({ id, owner_id: owner, purpose, content_type: "image/jpeg", size_bytes: bytes.length, sha256: sha(bytes), owner_item: null, object_key: key, created_at: at(0).toISOString(), completed_at: at(0).toISOString(), retention_until: null, source_ref: "test:" + id });
  return { id, key, bytes };
}

describe("media content backup (SQLite content database) @E2E-339", () => {
  it("writes an encrypted set that verifies, restores byte for byte, and passes the drill; quarantine is left out", async () => {
    const w = await world();
    try {
      const a = await add(w, "public_photo", "PUBLIC-PHOTO-BYTES-ONE");
      const b = await add(w, "issue_photo", "PRIVATE-CITIZEN-PHOTO-BYTES");
      await w.store.put("quarantine/" + "f".repeat(32), Buffer.from("WAITING-UPLOAD"));
      const r = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1) });
      expect(r.manifest.objects.map((o) => o.key).sort()).toEqual([a.key, b.key].sort());
      expect(r.manifest.database).toMatchObject({ engine: "sqlite", tables: { media_object: 2, media_variant: 0 } });
      expect([r.written, r.reused]).toEqual([2, 0]);
      // Nothing in the set is readable without the key: no file holds a recognisable piece of content.
      const all = [...fs.readdirSync(w.dir).map((f) => path.join(w.dir, f)), ...fs.readdirSync(path.join(w.dir, POOL)).map((f) => path.join(w.dir, POOL, f))].filter((f) => fs.statSync(f).isFile());
      for (const f of all) { const body = fs.readFileSync(f).toString("latin1"); if (!f.endsWith(".json")) expect(body).not.toMatch(/PUBLIC-PHOTO|PRIVATE-CITIZEN|WAITING-UPLOAD|SQLite format/); }
      expect(await verifyContentBackup(r.manifestFile, KEY)).toEqual([]);
      expect((await verifyContentBackup(r.manifestFile, OTHER))[0]).toMatch(/authentication failed/);

      const out = path.join(tmp, "restored");
      const rest = await restoreContentBackup({ manifestFile: r.manifestFile, key: KEY, destDir: out });
      expect(fs.readFileSync(path.join(rest.storeDir, ...a.key.split("/")))).toEqual(a.bytes);
      expect(fs.readFileSync(path.join(rest.storeDir, ...b.key.split("/")))).toEqual(b.bytes);
      expect(fs.existsSync(path.join(rest.storeDir, "quarantine"))).toBe(false);
      const copy = SqliteDb.open(rest.dbFile!);
      try { expect((await new MediaRepo(copy).get(a.id))).toMatchObject({ state: "ready", object_key: a.key }); } finally { await copy.close(); }
      await expect(restoreContentBackup({ manifestFile: r.manifestFile, key: KEY, destDir: out })).rejects.toThrow(/not empty/);

      const drill = await contentDrill({ manifestFile: r.manifestFile, key: KEY });
      expect(drill).toMatchObject({ ok: true, problems: [], objects: 2, readyObjects: 2, database: "checked" });
      expect(await latestContentBackup(w.dir)).toBe(r.manifestFile);
    } finally { await w.close(); }
  });

  it("a second set shares unchanged files, a changed or new object gets its own, and rotation removes what no set names", async () => {
    const w = await world();
    try {
      const a = await add(w, "public_photo", "ONE");
      const b = await add(w, "issue_photo", "TWO");
      const first = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1), keep: 2 });
      const c = await add(w, "video", "THREE");
      const second = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(2), keep: 2 });
      expect([second.reused, second.written]).toEqual([2, 1]);
      expect(fs.readdirSync(path.join(w.dir, POOL))).toHaveLength(3);
      // b is removed from the store (a purge); a changed file under an old key would get a new pool name too.
      await w.store.delete(b.key);
      await w.repo.hardDelete(b.id);
      const third = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(3), keep: 2 });
      expect(third.rotated).toContain(path.basename(first.manifestFile));
      expect(fs.existsSync(first.manifestFile)).toBe(false);
      expect(fs.existsSync(path.join(w.dir, (first.manifest.database as { file: string }).file))).toBe(false);
      expect(fs.readdirSync(path.join(w.dir, POOL))).toHaveLength(3); // b is still named by the second set
      await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(4), keep: 2 });
      expect(fs.readdirSync(path.join(w.dir, POOL))).toHaveLength(2); // now no set names b
      expect(await verifyContentBackup(third.manifestFile, KEY)).toEqual([]);
      expect(a.key).not.toBe(c.key);
    } finally { await w.close(); }
  });

  it("a flipped byte, a missing file and a wrong key are all found, and nothing is restored from a bad set", async () => {
    const w = await world();
    try {
      const a = await add(w, "public_photo", "ONE-ONE-ONE");
      await add(w, "video", "TWO-TWO-TWO");
      const r = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1) });
      const pool = path.join(w.dir, POOL, r.manifest.objects.find((o) => o.key === a.key)!.pool);
      const good = fs.readFileSync(pool);
      const bad = Buffer.from(good); bad[bad.length - 20] ^= 1;
      fs.writeFileSync(pool, bad);
      expect((await verifyContentBackup(r.manifestFile, KEY)).join(" ")).toMatch(/does not match its checksum/);
      await expect(restoreContentBackup({ manifestFile: r.manifestFile, key: KEY, destDir: path.join(tmp, "r1") })).rejects.toThrow(/does not verify/);
      expect(fs.existsSync(path.join(tmp, "r1"))).toBe(false);
      fs.rmSync(pool);
      expect((await verifyContentBackup(r.manifestFile, KEY)).join(" ")).toMatch(/ENOENT/);
      fs.writeFileSync(pool, good);
      expect(await verifyContentBackup(r.manifestFile, KEY)).toEqual([]);
      const dbFile = path.join(w.dir, (r.manifest.database as { file: string }).file);
      const db = fs.readFileSync(dbFile); db[db.length - 30] ^= 1; fs.writeFileSync(dbFile, db);
      expect((await verifyContentBackup(r.manifestFile, KEY)).join(" ")).toMatch(/database file/);
    } finally { await w.close(); }
  });

  it("the drill finds a ready row whose file is not in the backup, and a file whose checksum differs from the database", async () => {
    const w = await world();
    try {
      const a = await add(w, "public_photo", "DRILL-ONE");
      const b = await add(w, "video", "DRILL-TWO");
      await w.store.delete(a.key); // the database says ready, the store has lost it
      await w.store.put(b.key, Buffer.from("DRILL-TWO-ALTERED")); // not the bytes the database recorded
      const r = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1) });
      const drill = await contentDrill({ manifestFile: r.manifestFile, key: KEY });
      expect(drill.ok).toBe(false);
      expect(drill.problems.join("\n")).toContain(`${a.id}: file ${a.key} is not in the backup`);
      expect(drill.problems.join("\n")).toContain(`${b.id}: file checksum differs from the database`);
    } finally { await w.close(); }
  });

  it("variants are checked, and a file erased from an account stays out of later sets but in earlier ones until they rotate", async () => {
    const w = await world();
    try {
      const a = await add(w, "video", "VIDEO-ORIGINAL");
      await w.store.put(`private/${a.id}.hls/360p/index.m3u8`, Buffer.from("#EXTM3U"));
      await w.repo.addVariant({ media_id: a.id, variant: "hls_360p", object_key: `private/${a.id}.hls/360p/index.m3u8`, content_type: "application/vnd.apple.mpegurl", width: 640, height: 360, size_bytes: 7, sha256: sha(Buffer.from("#EXTM3U")) });
      const mine = await add(w, "issue_photo", "CITIZEN-FILE", "c".repeat(64));
      const before = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1) });
      expect(before.manifest.objects.map((o) => o.key)).toContain(`private/${a.id}.hls/360p/index.m3u8`);
      expect((await contentDrill({ manifestFile: before.manifestFile, key: KEY })).ok).toBe(true);
      // Erase the person, purge, back up again.
      await w.repo.eraseOwners(["c".repeat(64)], at(2).toISOString());
      for (const row of await w.repo.erased(10)) await remove(w.repo, w.store, row);
      const after = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(4), keep: 1 });
      expect(after.manifest.objects.map((o) => o.key)).not.toContain(mine.key);
      expect(after.rotated).toContain(path.basename(before.manifestFile)); // the earlier set, which still held the file, is gone with rotation
      expect(fs.readdirSync(path.join(w.dir, POOL))).toHaveLength(after.manifest.objects.length);
      expect((await readContentManifest(after.manifestFile)).objects.length).toBe(2);
    } finally { await w.close(); }
  });

  it("a MySQL content database without the MySQL tooling is recorded as NOT in the set", async () => {
    const fake = { engine: "mysql" } as unknown as Db;
    const store = new LocalObjectStore(path.join(tmp, "store"), "s");
    await store.put("private/" + "a".repeat(32), Buffer.from("x"));
    const r = await createContentBackup({ dir: path.join(tmp, "b"), key: KEY, db: fake, store, now: at(1) });
    expect(r.manifest.database).toMatchObject({ engine: "mysql", mysqlManifest: null });
    expect((r.manifest.database as { note: string }).note).toMatch(/NOT in this set/);
    expect(r.manifest.objects).toHaveLength(1);
    expect(await contentDrill({ manifestFile: r.manifestFile, key: KEY })).toMatchObject({ ok: true, database: "not checked (MySQL: use backup:mysql drill)" });
  });
});

const URL_ = process.env.MYSQL_TEST_URL, CONTAINER = process.env.MYSQL_TEST_CONTAINER;
if (URL_ && CONTAINER) describe("media content backup with a MySQL content database (real mysqldump through S-273) @E2E-339", { timeout: 120_000 }, () => {
  it("dumps pp_dev5_* with dev2's tool, restores it into another database with equal rows, and still holds the objects", async () => {
    const name = "pp_dev5_" + crypto.randomBytes(4).toString("hex"), copy = name + "_r";
    const base = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: base.host, port: base.port, user: base.user, password: base.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const w = await world(async () => { const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 }); return { db, close: async () => undefined }; });
    const login = parseLogin(URL_), admin = openServer(login, "mysql");
    try {
      const a = await add(w, "public_photo", "MYSQL-ONE");
      await add(w, "issue_photo", "MYSQL-TWO");
      const tools = mysqlTools(login, CONTAINER);
      const r = await createContentBackup({ dir: w.dir, key: KEY, db: w.db, store: w.store, now: at(1), mysql: { tools, database: name } });
      expect(r.manifest.database).toMatchObject({ engine: "mysql", name });
      expect(r.manifest.objects).toHaveLength(2);
      expect(await verifyContentBackup(r.manifestFile, KEY)).toEqual([]);
      const mysqlManifest = path.join(w.dir, (r.manifest.database as { mysqlManifest: string }).mysqlManifest);
      expect(readSet(mysqlManifest).databases[0].name).toBe(name);
      await restoreDatabase({ tools, manifestFile: mysqlManifest, database: name, into: copy, key: KEY, create: createDatabaseOn(admin) });
      const restored = new MysqlDb({ ...parseMysqlUrl(URL_, copy), poolSize: 2 });
      try { expect((await new MediaRepo(restored).get(a.id))).toMatchObject({ state: "ready", object_key: a.key }); expect(await new MediaRepo(restored).count()).toBe(2); } finally { await restored.close(); }
    } finally {
      await admin.close(); await w.close();
      await root.query(`DROP DATABASE IF EXISTS ${name}`); await root.query(`DROP DATABASE IF EXISTS ${copy}`); await root.end();
    }
  });
});
