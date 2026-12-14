/**
 * S-256: a release carries its schema and row changes to stores that run on MySQL. A SQLite migration without its MySQL counterpart fails here
 * (no MySQL needed). The rehearsal of a whole upgrade against MySQL 8.4 is at the end.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { surveySqliteObjects } from "../../scripts/survey-schema-lib";
import { closeStores, createSessionAsync, migrate as migrateCivic, resetDbForTests } from "../../server/civic/core";
import { checkAuditMigrations } from "../../server/civic/core/auditSwitch";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { STORE_NAMES, getStore, migrateStore, registerMigration, registeredMigrations, storeFile } from "../../server/civic/core/stores";
import { enableStores } from "../../server/civic/core/storeSwitch";
import { clearSwitchedStores } from "../../server/civic/core/switchedStores";
import { MysqlDb, SqliteDb, checksumOf, migrate, mysqlStatements, parseMysqlUrl, policyViolations, type Db } from "../../server/data";
import { copyStore, verifyStore } from "../../server/data/cutover";
import { runMigrationJob } from "../../server/data/migrateJob";
import { auditMigrations } from "../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";
import { surveyMysqlMigrations } from "../../server/data/schema/survey";
import { BASELINE, BASELINE_ID, UPGRADES, type UpgradeStore } from "../../server/data/schema/upgrades";

const MYSQL_URL = process.env.MYSQL_TEST_URL;
const LISTS = { identity: identityMysqlMigrations, issues: issuesMysqlMigrations, survey: surveyMysqlMigrations, audit: auditMigrations };
const mysqlText = (store: UpgradeStore): string => LISTS[store]().map((m) => (typeof m.sql === "string" ? m.sql : m.sql.mysql ?? "")).join(";\n");

const HOW = "add an entry to UPGRADES in server/data/schema/upgrades.ts (docs/backend/MIGRATIONS.md, \"A change to a store\")";

describe("every SQLite migration of a switchable store has a MySQL counterpart @E2E-350", () => {
  identitySqliteObjects(); issuesSqliteObjects(); surveySqliteObjects(); // loads every module that registers a migration

  it.each(STORE_NAMES)("%s: each migration is in the baseline or has an upgrade, unchanged", (store) => {
    const registered = registeredMigrations().filter((m) => m.store === store);
    const covered = BASELINE[store].covers;
    const after = registered.filter((m) => !(m.id in covered));
    // compared without order: a new migration of a module that loads early is registered before older ones, while its upgrade is appended last
    expect(after.map((m) => m.id).sort(), `SQLite ${store} migration without a MySQL counterpart: ${HOW}`).toEqual(UPGRADES[store].map((u) => u.sqlite).sort());
    const expected = { ...covered, ...Object.fromEntries(UPGRADES[store].map((u) => [u.sqlite, u.sqliteSha256])) };
    expect(Object.fromEntries(registered.map((m) => [m.id, checksumOf(m.sql)])), "a SQLite migration was edited, removed or renamed: never do that, add a new one").toEqual(expected);
  });

  // Databases have applied these as <store>_mysql_002.. : add new ids to the end of the list here too, never insert or reorder.
  const PINNED: Record<UpgradeStore, string[]> = {
    identity: ["photo_submissions_002_media_id", "households_004_indexes", "identity_005_enrolment_code_index"],
    issues: ["issues_006_rebuttal_index", "issues_007_read_heartbeat", "issues_008_sweep_indexes"],
    survey: ["consult_003_audio_media_id"],
    audit: [],
  };
  it.each(STORE_NAMES)("%s: released upgrade entries keep their places", (store) => {
    expect(UPGRADES[store].map((u) => u.sqlite).slice(0, PINNED[store].length)).toEqual(PINNED[store]);
  });

  it.each(STORE_NAMES)("%s: the baseline that databases applied has not been regenerated", (store) => {
    const first = LISTS[store]()[0];
    expect(first.id).toBe(BASELINE_ID[store]);
    expect(checksumOf((first.sql as { mysql: string }).mysql), "the baseline is frozen: put the change in upgrades.ts").toBe(BASELINE[store].mysqlSha256);
  });

  it("upgrade entries are well formed", () => {
    for (const [store, list] of Object.entries(UPGRADES)) for (const u of list) {
      const at = `${store} ${u.sqlite}`;
      expect(!!u.none !== !!(u.schema || u.rows?.length), `${at}: give schema and/or rows, or else none with the reason`).toBe(true);
      expect(u.schema ?? "", `${at}: row changes go in rows`).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/im);
      for (const r of u.rows ?? []) expect(r, `${at}: each entry of rows is one INSERT, UPDATE, DELETE or REPLACE`).toMatch(/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i);
      if (store === "audit") expect(u.rows, "the audit log is append-only").toBeUndefined();
    }
    expect(policyViolations(STORE_NAMES.flatMap((s) => LISTS[s]()))).toEqual([]);
  });

  it("splits MySQL text into single statements, keeping trigger bodies whole", () => {
    for (const store of STORE_NAMES) for (const m of LISTS[store]()) {
      const sql = typeof m.sql === "string" ? m.sql : m.sql.mysql ?? "";
      for (const s of mysqlStatements(sql)) expect(s.replace(/^\s*--.*$/gm, "").trim()).toMatch(/^(CREATE|ALTER|DROP|INSERT IGNORE)\b/i);
    }
    const trigger = "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN IF NEW.x = 'END;' THEN SET NEW.y = CASE WHEN 1 THEN 2 END; END IF; END";
    expect(mysqlStatements(`-- a; b\nALTER TABLE a ADD c INT;\n${trigger};\n\`x;y\`;`)).toEqual(["-- a; b\nALTER TABLE a ADD c INT", trigger, "`x;y`"]);
  });

  it.each(STORE_NAMES)("%s: the MySQL files and upgrades end with the tables, columns, indexes and triggers SQLite has", (store) => {
    migrateStore(store);
    if (store === "issues") issuesSqliteObjects(); // adds the lazily created column, as the application does
    const lite = getStore(store);
    const objects = lite.prepare("SELECT type, name FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> 'migrations'").all() as { type: string; name: string }[];
    const columns = Object.fromEntries(objects.filter((o) => o.type === "table").map((o) => [o.name, (lite.prepare(`PRAGMA table_info(${o.name})`).all() as { name: string }[]).map((c) => c.name)]));
    const my = shapeOf(mysqlText(store));
    if (store === "audit") delete my.tables.audit_head; // exists on MySQL only
    expect(my.tables, HOW).toEqual(columns);
    const names = (type: string) => objects.filter((o) => o.type === type).map((o) => o.name).sort();
    expect([...my.indexes].filter((i) => !i.startsWith("fk_")).sort(), HOW).toEqual(names("index"));
    expect([...my.triggers].sort(), HOW).toEqual(names("trigger"));
  });
});

/** Tables with their columns in order, index names and trigger names that MySQL DDL ends with. */
function shapeOf(ddl: string): { tables: Record<string, string[]>; indexes: Set<string>; triggers: Set<string> } {
  const tables: Record<string, string[]> = {}, indexes = new Set<string>(), triggers = new Set<string>();
  const text = ddl.replace(/--[^\n]*/g, ""); // backticks stay until a name is read: a column may be called `key`
  const items = (s: string): string[] => { const out = [""]; let depth = 0; for (const c of s) { if (c === "(") depth++; if (c === ")") depth--; if (c === "," && !depth) out.push(""); else out[out.length - 1] += c; } return out.map((x) => x.trim()); };
  const statement = /\b(CREATE TABLE(?: IF NOT EXISTS)?|DROP TABLE(?: IF EXISTS)?|ALTER TABLE|CREATE(?: UNIQUE)? INDEX|DROP INDEX|CREATE TRIGGER|DROP TRIGGER(?: IF EXISTS)?)\s+`?(\w+)`?/gi;
  for (const m of text.matchAll(statement)) {
    const verb = m[1].toUpperCase(), name = m[2], rest = text.slice(m.index + m[0].length).split(";")[0];
    if (verb.startsWith("CREATE TABLE")) {
      const body = rest.slice(rest.indexOf("(") + 1, rest.lastIndexOf(")"));
      tables[name] = items(body).filter((i) => !/^(PRIMARY|UNIQUE|KEY|INDEX|CHECK|CONSTRAINT|FOREIGN)\b/i.test(i)).map((i) => i.split(/\s+/)[0].replace(/`/g, ""));
    } else if (verb.startsWith("DROP TABLE")) delete tables[name];
    else if (verb.startsWith("CREATE TRIGGER")) triggers.add(name);
    else if (verb.startsWith("DROP TRIGGER")) triggers.delete(name);
    else if (verb.startsWith("CREATE")) indexes.add(name);
    else if (verb === "DROP INDEX") indexes.delete(name);
    else for (const clause of items(rest).map((x) => x.replace(/`/g, ""))) {
      let c: RegExpExecArray | null;
      if ((c = /^ADD\s+(?:UNIQUE\s+)?(?:INDEX|KEY)\s+(\w+)/i.exec(clause))) indexes.add(c[1]);
      else if ((c = /^DROP\s+(?:INDEX|KEY)\s+(\w+)/i.exec(clause))) indexes.delete(c[1]);
      else if (/^(ADD|DROP)\s+(CONSTRAINT|PRIMARY|FOREIGN|CHECK|UNIQUE)\b/i.test(clause)) continue;
      else if ((c = /^ADD\s+(?:COLUMN\s+)?(\w+)/i.exec(clause))) tables[name].push(c[1]);
      else if ((c = /^DROP\s+(?:COLUMN\s+)?(\w+)/i.exec(clause))) tables[name] = tables[name].filter((x) => x !== c![1]);
      else if ((c = /^RENAME\s+COLUMN\s+(\w+)\s+TO\s+(\w+)/i.exec(clause))) tables[name] = tables[name].map((x) => (x === c![1] ? c![2] : x));
    }
  }
  return { tables, indexes, triggers };
}

describe("the app refuses a MySQL schema that is behind the release @E2E-350", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-behind-"));
  afterAll(() => { closeStores(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it("a store: not migrated at all, a migration not applied, a migration edited", async () => {
    const saved = process.env.CIVIC_DB;
    process.env.CIVIC_DB = path.join(tmp, "civic.db"); closeStores();
    const env = { PP_IDENTITY_STORE: "data", PP_STORE_CUTOVER_MARKER: path.join(tmp, "m.json") };
    const file = path.join(tmp, "target.db");
    const start = () => enableStores({ env, open: () => SqliteDb.open(file) });
    const sql = async (text: string) => { const d = SqliteDb.open(file); try { await d.exec(text); } finally { await d.close(); } };
    try {
      await sql("SELECT 1");
      await expect(start()).rejects.toThrow(/never been migrated.*db:migrate/);
      await sql("CREATE TABLE migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT)");
      await expect(start()).rejects.toThrow(/behind this release \(not applied: identity_mysql_001_baseline\b.*db:migrate/);
      await sql("INSERT INTO migrations VALUES ('identity_mysql_001_baseline', 't', 'other')");
      await expect(start()).rejects.toThrow(/different version of these migrations: identity_mysql_001_baseline/);
      expect(fs.existsSync(env.PP_STORE_CUTOVER_MARKER)).toBe(false);
    } finally { closeStores(); if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved; }
  });

  it("the audit log: refuses a missing migration, and accepts an unreadable record only while there is nothing but the baseline", async () => {
    const db = SqliteDb.open(":memory:");
    try {
      await expect(checkAuditMigrations(db)).resolves.toBeUndefined(); // no migrations table: nothing after the baseline to miss
      await migrate(db, auditMigrations());
      await expect(checkAuditMigrations(db)).resolves.toBeUndefined();
      await db.run("DELETE FROM migrations");
      await expect(checkAuditMigrations(db)).rejects.toThrow(/behind this release.*audit_001_log/);
    } finally { await db.close(); }
  });
});

const RELEASED = UPGRADES.identity.length; // entries that ship with the code; the rehearsal adds one and takes it away again

describe.skipIf(!MYSQL_URL)("upgrading a switched store on MySQL 8.4 @E2E-350", { timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-upgrade-"));
  const names: string[] = [];
  const open: Db[] = [];
  const saved = process.env.CIVIC_DB;
  const scratch = async (): Promise<{ db: MysqlDb; url: string }> => {
    const admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    const name = "pp_upgrade_" + crypto.randomBytes(6).toString("hex");
    try { await admin.exec(`CREATE DATABASE ${name}`); } finally { await admin.close(); }
    names.push(name);
    const url = new URL(MYSQL_URL!); url.pathname = "/" + name;
    const db = new MysqlDb({ ...parseMysqlUrl(url.toString()), poolSize: 2 });
    open.push(db);
    return { db, url: url.toString() };
  };
  const copy = async (target: Db) => {
    const source = SqliteDb.open(storeFile("identity"), { readOnly: true });
    try { return await copyStore({ store: "identity", source, target }); } finally { await source.close(); }
  };
  afterAll(async () => {
    UPGRADES.identity.length = RELEASED;
    clearSwitchedStores(); resetDbForTests();
    for (const d of open) await d.close();
    const admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    for (const n of names) await admin.exec(`DROP DATABASE IF EXISTS ${n}`);
    await admin.close();
    if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses until db:migrate has run, then has the new columns and rows; a new database takes its rows from the copy", async () => {
    process.env.CIVIC_DB = path.join(dir, "civic.db"); closeStores(); migrateCivic();
    await createSessionAsync("p-before", {});
    const live = await scratch();
    const next = "identity_mysql_" + String(RELEASED + 2).padStart(3, "0") + "_zz_001_notice";
    const env = { PP_IDENTITY_STORE: "data", PP_DB_IDENTITY_URL: live.url, PP_STORE_CUTOVER_MARKER: path.join(dir, "m.json") };
    expect((await runMigrationJob([{ name: "identity", db: live.db }])).ok).toBe(true);
    expect((await copy(live.db)).verify.ok).toBe(true);
    await (await enableStores({ env })).close(); clearSwitchedStores();

    // the next release: a new column, a new table and a row in it
    const sqlite = "CREATE TABLE zz_notice (id TEXT PRIMARY KEY, body TEXT NOT NULL);\nINSERT INTO zz_notice (id, body) VALUES ('n1', 'hello');\nALTER TABLE sessions ADD COLUMN zz_extra TEXT;";
    registerMigration("zz_001_notice", sqlite, "identity");
    UPGRADES.identity.push({
      sqlite: "zz_001_notice", sqliteSha256: checksumOf(sqlite),
      schema: "CREATE TABLE IF NOT EXISTS zz_notice (id VARCHAR(190) COLLATE utf8mb4_bin NOT NULL, body MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL, PRIMARY KEY (id)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\nALTER TABLE sessions ADD COLUMN zz_extra MEDIUMTEXT COLLATE utf8mb4_bin;",
      rows: ["INSERT INTO zz_notice (id, body) VALUES ('n1', 'hello')"],
    });

    await expect(enableStores({ env })).rejects.toThrow("behind this release (not applied: " + next);
    const job = await runMigrationJob([{ name: "identity", db: live.db }]);
    expect(job.reports[0]).toMatchObject({ applied: [next, next + "_rows"] });
    const started = await enableStores({ env });
    expect(await identityDb().all("SELECT id, body FROM zz_notice")).toEqual([{ id: "n1", body: "hello" }]);
    await createSessionAsync("p-after", {});
    expect(await live.db.all("SELECT person_id FROM sessions ORDER BY person_id")).toHaveLength(2);
    await started.close(); clearSwitchedStores();
    expect((await runMigrationJob([{ name: "identity", db: live.db }])).reports[0].applied).toEqual([]);

    // a database made after that release: the rows step is recorded without running, so the copy finds the table empty
    const fresh = await scratch();
    expect((await runMigrationJob([{ name: "identity", db: fresh.db }])).ok).toBe(true);
    expect(await fresh.db.all("SELECT id FROM zz_notice")).toEqual([]);
    closeStores(); migrateCivic();
    expect((await copy(fresh.db)).verify.ok).toBe(true);
    const source = SqliteDb.open(storeFile("identity"), { readOnly: true });
    try { expect(await verifyStore({ store: "identity", source, target: fresh.db })).toMatchObject({ ok: true }); } finally { await source.close(); }
  });

  it("finishes a schema step that was interrupted partway", async () => {
    const t = await scratch();
    const base = { id: "a", sql: { mysql: "CREATE TABLE t (id INT PRIMARY KEY, old INT);" } };
    await migrate(t.db, [base]);
    const done = [
      "ALTER TABLE t ADD COLUMN x INT;",
      "CREATE INDEX i_x ON t (x);",
      "CREATE TRIGGER t_x BEFORE INSERT ON t FOR EACH ROW BEGIN IF NEW.x < 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no; END'; END IF; END;",
      "ALTER TABLE t DROP COLUMN old;",
    ];
    for (const s of done) await t.db.exec(s); // the statements MySQL had committed when the run died, with no record of the step
    const step = { id: "b", sql: { mysql: [...done, "ALTER TABLE t ADD COLUMN y INT;"].join("\n") } };
    expect(await migrate(t.db, [base, step])).toEqual({ applied: ["b"] });
    await t.db.run("INSERT INTO t (id, x, y) VALUES (1, 2, 3)");
    await expect(t.db.run("INSERT INTO t (id, x) VALUES (2, -1)")).rejects.toThrow(/no; END/);
    const bad = { id: "c", sql: { mysql: "ALTER TABLE t ADD COLUMN y INT;\nALTER TABLE nowhere ADD COLUMN z INT;" } };
    await expect(migrate(t.db, [base, step, bad])).rejects.toThrow(/migration c failed.*nowhere/);
    expect((await t.db.all("SELECT id FROM migrations")).length).toBe(2);
  });

  it("does not run row changes on a new database whose first migration stopped partway", async () => {
    const t = await scratch();
    const base = { id: "a", sql: { mysql: "CREATE TABLE t (id INT PRIMARY KEY)" } };
    const rows = { id: "c", sql: { mysql: "INSERT INTO t (id) VALUES (1)" }, rows: ["INSERT INTO t (id) VALUES (1)"] };
    await expect(migrate(t.db, [base, { id: "b", sql: { mysql: "ALTER TABLE nowhere ADD COLUMN z INT" } }, rows])).rejects.toThrow(/migration b failed/);
    await migrate(t.db, [base, { id: "b", sql: { mysql: "ALTER TABLE t ADD COLUMN z INT" } }, rows]);
    expect(await t.db.all("SELECT id FROM t")).toEqual([]);
    expect((await t.db.all("SELECT id FROM migrations")).length).toBe(3);
  });

  it("keeps nothing of a rows step that fails, so it can be run again", async () => {
    const t = await scratch();
    const list = [{ id: "a", sql: { mysql: "CREATE TABLE t (id INT PRIMARY KEY)" } }];
    await migrate(t.db, list);
    const rows = (second: string) => ({ id: "b", sql: { mysql: second }, rows: ["INSERT INTO t (id) VALUES (1)", second] });
    await expect(migrate(t.db, [...list, rows("INSERT INTO nowhere (id) VALUES (1)")])).rejects.toThrow(/migration b failed/);
    expect(await t.db.all("SELECT id FROM t")).toEqual([]);
    await migrate(t.db, [...list, rows("INSERT INTO t (id) VALUES (2)")]);
    expect(await t.db.all("SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
  });
});
