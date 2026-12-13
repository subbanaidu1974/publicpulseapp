/**
 * S-256: a refused start must leave the schema of every SQLite file as it was. The release under test has a SQLite migration that the files do
 * not have yet; if a refused start applied it, the restored previous release (which compares columns exactly) would not start either.
 * The MySQL side is stood in for by SQLite files where possible; the checks of tables and contents need MySQL 8.4.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "../../server/civic/index"; // registers every table of every store, as the server does
import "../../server/people-api";
import "../../server/photo-submissions";
import { migrate as migrateCivic, resetDbForTests } from "../../server/civic/core";
import { STORE_NAMES, previewStore, registerMigration, storeFile } from "../../server/civic/core/stores";
import { startStorage } from "../../server/civic/core/startStorage";
import { enableStores } from "../../server/civic/core/storeSwitch";
import { clearSwitchedStores, switchedStoreNames } from "../../server/civic/core/switchedStores";
import { MysqlDb, SqliteDb, migrate, parseMysqlUrl, type Db } from "../../server/data";
import { copyStore } from "../../server/data/cutover";
import { auditMigrations } from "../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { expectedMigrations } from "../../server/data/schema/upgrades";

let dir = "";
let open: Db[] = [];
const saved = process.env.CIVIC_DB;

const schema = (): Record<string, unknown[]> => Object.fromEntries(STORE_NAMES.map((s) => {
  const d = new DatabaseSync(storeFile(s), { readOnly: true });
  try { return [s, d.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()]; } finally { d.close(); }
}));
const target = (name: string): Db => { const d = SqliteDb.open(path.join(dir, name)); open.push(d); return d; };
/** A store database whose migrations are those of the release, less the last `behind`. */
async function storeTarget(behind: number): Promise<Db> {
  const d = target("identity-target.db");
  await d.exec("CREATE TABLE migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT)");
  const list = expectedMigrations("identity");
  for (const m of list.slice(0, list.length - behind)) await d.run("INSERT INTO migrations VALUES (?, 't', ?)", [m.id, m.checksum]);
  return d;
}
async function auditTarget(behind: boolean): Promise<{ db: Db; redactDb: Db }> {
  const db = target("audit-target.db");
  await migrate(db, auditMigrations());
  if (behind) await db.run("DELETE FROM migrations");
  return { db, redactDb: db };
}

let n = 0;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-refused-"));
  process.env.CIVIC_DB = path.join(dir, "civic.db");
  resetDbForTests(); migrateCivic(); resetDbForTests(); // the files as the previous release left them
  n++;
  for (const s of STORE_NAMES) registerMigration(`zz_${s}_${n}`, `CREATE TABLE zz_${s}_${n} (x TEXT PRIMARY KEY)`, s); // what the next release adds
});
afterEach(async () => {
  resetDbForTests();
  for (const d of open) await d.close().catch(() => undefined);
  open = [];
  if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  PP_STORE_CUTOVER_MARKER: path.join(dir, "stores.json"), PP_AUDIT_CUTOVER_MARKER: path.join(dir, "audit.json"), ...extra,
});
const switched = (): void => fs.writeFileSync(path.join(dir, "stores.json"), JSON.stringify({ identity: "2026-12-01T00:00:00.000Z" }));

describe("a refused start changes no SQLite schema @E2E-350", () => {
  it("a switched store whose database is behind the release", async () => {
    switched();
    const db = await storeTarget(1);
    const before = schema();
    await expect(enableStores({ env: env({ PP_IDENTITY_STORE: "data" }), open: () => db })).rejects.toThrow(/behind this release/);
    expect(schema()).toEqual(before);
  });

  it("server start: the audit database is ready but a store database is behind", async () => {
    switched();
    const audit = await auditTarget(false);
    const db = await storeTarget(1);
    const before = schema();
    await expect(startStorage({ env: env({ PP_AUDIT_STORE: "data", PP_IDENTITY_STORE: "data" }), audit, open: () => db })).rejects.toThrow(/identity database is behind/);
    expect(schema()).toEqual(before);
    expect(switchedStoreNames()).toEqual([]);
    expect(fs.existsSync(path.join(dir, "audit.json"))).toBe(false);
  });

  it("server start: the audit database is behind", async () => {
    const audit = await auditTarget(true);
    const before = schema();
    await expect(startStorage({ env: env({ PP_AUDIT_STORE: "data" }), audit })).rejects.toThrow(/audit database/);
    expect(schema()).toEqual(before);
  });
});

const MYSQL_URL = process.env.MYSQL_TEST_URL;

describe.skipIf(!MYSQL_URL)("the checks of a first switch, on MySQL 8.4 @E2E-350", { timeout: 120_000 }, () => {
  const name = "pp_refused_" + Math.random().toString(16).slice(2, 14);
  let admin: MysqlDb;
  let url = "";
  beforeAll(async () => {
    admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    await admin.exec(`CREATE DATABASE ${name}`);
    const u = new URL(MYSQL_URL!); u.pathname = "/" + name; url = u.toString();
  });
  afterAll(async () => { await admin?.exec(`DROP DATABASE IF EXISTS ${name}`); await admin?.close(); });

  it("refuses without migrating the file, and after the copy switches and only then migrates it", async () => {
    const target = new MysqlDb({ ...parseMysqlUrl(url), poolSize: 2 });
    open.push(target);
    await migrate(target, identityMysqlMigrations());
    const settings = env({ PP_IDENTITY_STORE: "data", PP_DB_IDENTITY_URL: url });
    const before = schema();
    await expect(enableStores({ env: settings })).rejects.toThrow(/does not have this release's schema/); // the new table is not there
    expect(schema()).toEqual(before);

    // MySQL gets what the release adds on SQLite, and the rows of a migrated copy
    for (let i = 1; i <= n; i++) await target.exec(`CREATE TABLE zz_identity_${i} (x VARCHAR(190) NOT NULL PRIMARY KEY)`);
    const scratch = fs.mkdtempSync(path.join(dir, "copy-"));
    const source = SqliteDb.open(previewStore("identity", scratch), { readOnly: true });
    try { expect((await copyStore({ store: "identity", source, target })).verify.ok).toBe(true); } finally { await source.close(); }
    expect(schema()).toEqual(before);

    const done = await enableStores({ env: settings });
    await done.close(); clearSwitchedStores();
    expect(done.switched).toEqual(["identity"]);
    expect(schema()).not.toEqual(before);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith(".switch-check-"))).toEqual([]);
  });
});
