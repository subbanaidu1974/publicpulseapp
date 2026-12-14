import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "../../server/civic/index"; // registers every table of every store, as the server does
import "../../server/people-api";
import "../../server/photo-submissions";
import { closeStores, createSessionAsync, migrate as migrateCivic, resetDbForTests } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { storeFile } from "../../server/civic/core/stores";
import { StoreSwitchRefused, enableStores, readStoreMarker, requestedStores, storeMarkerPath } from "../../server/civic/core/storeSwitch";
import { clearSwitchedStores, switchedStoreNames } from "../../server/civic/core/switchedStores";
import { MysqlDb, SqliteDb, migrate, parseMysqlUrl } from "../../server/data";
import { copyStore } from "../../server/data/cutover";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

const MYSQL_URL = process.env.MYSQL_TEST_URL;

describe("which stores are asked for @E2E-350", () => {
  it("is nothing unless a variable says data, and refuses any other value", () => {
    expect(requestedStores({})).toEqual([]);
    expect(requestedStores({ PP_IDENTITY_STORE: "sqlite", PP_ISSUES_STORE: "" })).toEqual([]);
    expect(requestedStores({ PP_SURVEY_STORE: " DATA ", PP_IDENTITY_STORE: "data" })).toEqual(["identity", "survey"]);
    expect(() => requestedStores({ PP_ISSUES_STORE: "mysql" })).toThrow(StoreSwitchRefused);
  });

  it("refuses to start without a store that was switched before, and on a marker it cannot read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-switch-"));
    const env = { PP_STORE_CUTOVER_MARKER: path.join(dir, "m.json") };
    try {
      expect(await enableStores({ env })).toMatchObject({ switched: [] });
      fs.writeFileSync(env.PP_STORE_CUTOVER_MARKER, JSON.stringify({ identity: "2026-12-13T00:00:00.000Z" }));
      await expect(enableStores({ env })).rejects.toThrow(/identity store was moved.*PP_IDENTITY_STORE=data/);
      fs.writeFileSync(env.PP_STORE_CUTOVER_MARKER, "{ not json");
      await expect(enableStores({ env })).rejects.toThrow(/cannot be read/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("switches nothing when a URL is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-switch-"));
    const saved = process.env.CIVIC_DB;
    process.env.CIVIC_DB = path.join(dir, "civic.db"); closeStores();
    try {
      await expect(enableStores({ env: { PP_IDENTITY_STORE: "data" } })).rejects.toThrow(/PP_DB_IDENTITY_URL is not set/);
      expect(switchedStoreNames()).toEqual([]);
      expect(fs.existsSync(storeMarkerPath({}))).toBe(false);
    } finally {
      closeStores();
      if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!MYSQL_URL)("switching the identity store to MySQL 8.4 @E2E-350", { timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-switch-mysql-"));
  const name = "pp_switch_" + randomUUID().replace(/-/g, "").slice(0, 16);
  const saved = process.env.CIVIC_DB;
  const env = { PP_IDENTITY_STORE: "data", PP_DB_IDENTITY_URL: "", PP_STORE_CUTOVER_MARKER: path.join(dir, "m.json") };
  let admin: MysqlDb;
  let target: MysqlDb;

  beforeAll(async () => {
    admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    await admin.exec(`CREATE DATABASE ${name}`);
    const url = new URL(MYSQL_URL!); url.pathname = "/" + name; env.PP_DB_IDENTITY_URL = url.toString();
    target = new MysqlDb({ ...parseMysqlUrl(env.PP_DB_IDENTITY_URL), poolSize: 2 });
    await migrate(target, identityMysqlMigrations());
  });
  afterAll(async () => {
    await target?.close();
    await admin?.exec(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.close();
    if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => { process.env.CIVIC_DB = path.join(dir, "civic.db"); closeStores(); migrateCivic(); });
  afterEach(() => { clearSwitchedStores(); resetDbForTests(); });

  it("hands an error thrown inside a transaction back unchanged, as SQLite does", async () => {
    class Refusal extends Error { code = "own_change"; }
    const refusal = new Refusal("the proposer cannot review their own change");
    await expect(target.tx(async () => { throw refusal; })).rejects.toBe(refusal);
    await expect(target.tx(async (tx) => tx.tx(async () => { throw refusal; }))).rejects.toBe(refusal);
    await expect(target.tx(async (tx) => tx.get("SELECT nothing FROM nowhere"))).rejects.toMatchObject({ name: "DbError" });
  });

  it("refuses a database that is not a copy, then switches to the copy, writes there, and will not go back", async () => {
    await createSessionAsync("p-before", {});
    await expect(enableStores({ env })).rejects.toThrow(/not a copy of the SQLite store/);
    expect(switchedStoreNames()).toEqual([]);

    const source = SqliteDb.open(storeFile("identity"), { readOnly: true });
    try { expect((await copyStore({ store: "identity", source, target })).verify.ok).toBe(true); } finally { await source.close(); }

    const done = await enableStores({ env });
    try {
      expect(done.switched).toEqual(["identity"]);
      expect(identityDb().engine).toBe("mysql");
      await createSessionAsync("p-after", {});
      const rows = await target.all<{ person_id: string }>("SELECT person_id FROM sessions ORDER BY person_id");
      expect(rows.map((r) => r.person_id)).toEqual(["p-after", "p-before"]);
    } finally { await done.close(); clearSwitchedStores(); }

    expect(readStoreMarker(env).identity).toBeTruthy();
    // a second start: the database has moved on from the frozen file, and that is accepted
    const again = await enableStores({ env });
    expect(again.switched).toEqual(["identity"]);
    await again.close(); clearSwitchedStores();
    await expect(enableStores({ env: { PP_STORE_CUTOVER_MARKER: env.PP_STORE_CUTOVER_MARKER } })).rejects.toThrow(/Its SQLite file is frozen/);
  });

  it("refuses a database whose schema is older than the store", async () => {
    await target.exec("ALTER TABLE sessions DROP COLUMN label");
    await expect(enableStores({ env })).rejects.toThrow(/table sessions has different columns/);
  });
});

describe.skipIf(!MYSQL_URL)("a second server on a switched issues store @E2E-350", { timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-switch-second-"));
  const name = "pp_switch_" + randomUUID().replace(/-/g, "").slice(0, 16);
  const saved = process.env.CIVIC_DB;
  let admin: MysqlDb;
  beforeAll(async () => { admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 }); await admin.exec(`CREATE DATABASE ${name}`); });
  afterAll(async () => {
    clearSwitchedStores(); closeStores();
    await admin?.exec(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.close();
    if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts with its own new SQLite files, which lack the column the IVR code adds on first use", async () => {
    const url = new URL(MYSQL_URL!); url.pathname = "/" + name;
    const target = new MysqlDb({ ...parseMysqlUrl(url.toString()), poolSize: 2 });
    await migrate(target, issuesMysqlMigrations());
    await target.close();
    const env = { PP_ISSUES_STORE: "data", PP_DB_ISSUES_URL: url.toString(), PP_STORE_CUTOVER_MARKER: path.join(dir, "m.json") };
    fs.writeFileSync(env.PP_STORE_CUTOVER_MARKER, JSON.stringify({ issues: "2026-12-13T00:00:00.000Z" })); // the first server switched it
    process.env.CIVIC_DB = path.join(dir, "civic.db"); closeStores(); // a new server: nothing has used the IVR here
    const r = await enableStores({ env });
    expect(r.switched).toEqual(["issues"]);
    await r.close();
  });
});

describe.skipIf(!MYSQL_URL)("the previous release on a database a newer one has migrated @E2E-350", { timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-switch-back-"));
  const name = "pp_switch_" + randomUUID().replace(/-/g, "").slice(0, 16);
  const saved = process.env.CIVIC_DB;
  const env = { PP_ISSUES_STORE: "data", PP_DB_ISSUES_URL: "", PP_STORE_CUTOVER_MARKER: path.join(dir, "m.json") };
  let admin: MysqlDb;
  let target: MysqlDb;
  const newerMigration = () => target.run("INSERT INTO migrations (id, applied_at, checksum) VALUES (?, ?, ?)", ["issues_mysql_900_from_a_newer_release", new Date().toISOString(), "x"]);
  const start = async () => { clearSwitchedStores(); const r = await enableStores({ env }); await r.close(); return r.switched; };

  beforeAll(async () => {
    admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    await admin.exec(`CREATE DATABASE ${name}`);
    const url = new URL(MYSQL_URL!); url.pathname = "/" + name; env.PP_DB_ISSUES_URL = url.toString();
    target = new MysqlDb({ ...parseMysqlUrl(env.PP_DB_ISSUES_URL), poolSize: 2 });
    await migrate(target, issuesMysqlMigrations());
    fs.writeFileSync(env.PP_STORE_CUTOVER_MARKER, JSON.stringify({ issues: "2026-12-13T00:00:00.000Z" }));
    process.env.CIVIC_DB = path.join(dir, "civic.db"); closeStores(); // the file never saw the newer release
  });
  afterAll(async () => {
    clearSwitchedStores(); closeStores();
    await target?.close();
    await admin?.exec(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.close();
    if (saved === undefined) delete process.env.CIVIC_DB; else process.env.CIVIC_DB = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses an extra column that no newer migration explains (a hand edit)", async () => {
    await target.exec("ALTER TABLE hamlet ADD COLUMN added_later TEXT");
    await expect(start()).rejects.toThrow(/table hamlet has different columns/);
  });

  it("starts once a newer release is recorded, and can still write to the table", async () => {
    await target.exec("ALTER TABLE hamlet ADD COLUMN added_with_default INT NOT NULL DEFAULT 7");
    await newerMigration();
    expect(await start()).toEqual(["issues"]);
    const columns = (await target.all<{ n: string; t: string }>("SELECT column_name AS n, data_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'hamlet' ORDER BY ordinal_position"))
      .filter((c) => !c.n.startsWith("added_")); // what the previous release inserts
    await target.run(`INSERT INTO hamlet (${columns.map((c) => c.n).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, columns.map((c) => (/int|double|decimal/.test(c.t) ? 1 : "1")));
    expect(await target.get("SELECT added_later, added_with_default FROM hamlet")).toEqual({ added_later: null, added_with_default: 7 });
  });

  it("still refuses a column that must be given, and a column this release knows being gone or renamed", async () => {
    await target.exec("ALTER TABLE hamlet ADD COLUMN must_be_given INT NOT NULL");
    await expect(start()).rejects.toThrow(/table hamlet has different columns/);
    await target.exec("ALTER TABLE hamlet DROP COLUMN must_be_given");
    const last = (await target.all<{ n: string }>("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'hamlet' ORDER BY ordinal_position")).map((r) => r.n).filter((n) => !n.startsWith("added_")).pop()!;
    await target.exec(`ALTER TABLE hamlet RENAME COLUMN ${last} TO renamed_by_newer`);
    await expect(start()).rejects.toThrow(/table hamlet has different columns/);
  });
});
