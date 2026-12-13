/**
 * S-256: the way back from MySQL to SQLite (`npm run cutover -- back`) keeps every row written since the switch and refuses rather than guess.
 * Synthetic data, throw-away MySQL databases; needs MYSQL_TEST_URL.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../../server/civic/index";
import "../../server/people-api";
import "../../server/photo-submissions";
import { audit, auditAsync, closeStores, createSessionAsync, getKeys, migrate as migrateCivic, redactFrozenAuditFor, resetDbForTests, useAuditWriter, verifyAuditChain } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { getStore, storeFile } from "../../server/civic/core/stores";
import { enableStores, readStoreMarker } from "../../server/civic/core/storeSwitch";
import { clearSwitchedStores } from "../../server/civic/core/switchedStores";
import { main } from "../../scripts/cutover";
import { readCutoverMarker, recordAuditCutover } from "../../server/data/auditCutoverGuard";
import { MysqlDb, parseMysqlUrl } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { CUTOVER_STORES, type CutoverStore } from "../../server/data/cutover";
import { enterWindow, leaveWindow } from "../../server/data/readOnlyWindow";

const MYSQL_URL = process.env.MYSQL_TEST_URL;
const ALL = CUTOVER_STORES.join(",");

describe.skipIf(!MYSQL_URL)("rollback from MySQL 8.4 to SQLite @E2E-350", { timeout: 300_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-back-"));
  const names = {} as Record<CutoverStore, string>;
  const dbs = {} as Record<CutoverStore, MysqlDb>;
  const env: NodeJS.ProcessEnv = {};
  const saved: Record<string, string | undefined> = {};
  const lines: string[] = [];
  const log = (s: string) => { lines.push(s); };
  const back = (stores = ALL) => main(["back", "--stores", stores, "--yes"], env, log);
  let admin: MysqlDb;
  const rows = (store: CutoverStore, sql: string): Record<string, unknown>[] => {
    const d = new DatabaseSync(storeFile(store), { readOnly: true });
    try { return d.prepare(sql).all() as Record<string, unknown>[]; } finally { d.close(); }
  };
  const files = () => fs.readdirSync(dir).filter((f) => /\.(db|json)(\.|$)/.test(f) && !/-(wal|shm)$/.test(f)).sort();
  const untouched = () => expect(files().filter((f) => /rollback/.test(f))).toEqual([]);

  beforeAll(async () => {
    for (const k of ["CIVIC_DB", "CIVIC_IDENTITY_DB", "CIVIC_ISSUES_DB", "CIVIC_SURVEY_DB", "CIVIC_AUDIT_DB"]) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.CIVIC_DB = path.join(dir, "civic.db");
    resetDbForTests(); migrateCivic();
    await createSessionAsync("p-before", {});
    audit("person:p-before", "test.before", "thing:1", { n: 1 });
    getStore("issues").prepare("INSERT INTO issue (id, category, village_lgd, department, status, reporter_id, created_at, updated_at) VALUES ('i-before','water','V','D','open','x','t','t')").run();

    admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), poolSize: 1 });
    Object.assign(env, { PP_READ_ONLY_FILE: path.join(dir, "flag"), PP_STORE_CUTOVER_MARKER: path.join(dir, "stores.json"), PP_AUDIT_CUTOVER_MARKER: path.join(dir, "audit.json") });
    for (const s of CUTOVER_STORES) {
      names[s] = `pp_back_${s}_${crypto.randomBytes(5).toString("hex")}`;
      await admin.exec(`CREATE DATABASE ${names[s]}`);
      const url = new URL(MYSQL_URL!); url.pathname = "/" + names[s];
      env[`PP_DB_${s.toUpperCase()}_URL`] = url.toString();
      dbs[s] = new MysqlDb({ ...parseMysqlUrl(url.toString()), poolSize: 3 });
    }
    // the real switch: copy, then start on MySQL
    expect(await main(["prepare"], env, log)).toBe(0);
    enterWindow(env);
    expect(await main(["run", "--yes"], env, log), lines.join("\n")).toBe(0);
    leaveWindow(env);
    const switched = await enableStores({ env: { ...env, PP_IDENTITY_STORE: "data", PP_ISSUES_STORE: "data", PP_SURVEY_STORE: "data" } });
    useAuditWriter(dbs.audit);
    recordAuditCutover((await new AuditStore(dbs.audit, getKeys()).head())!, env);

    // life on MySQL: new rows, a deleted row, new audit entries and an erasure
    await createSessionAsync("p-after", {});
    await identityDb().run("DELETE FROM sessions WHERE person_id = ?", ["p-before"]);
    await dbs.issues.run("INSERT INTO issue (id, category, village_lgd, department, status, reporter_id, created_at, updated_at) VALUES ('i-after','water','V','D','open','y','t','t')");
    // an id handed out and removed again must not be handed out a second time
    for (const id of [7, 9]) await dbs.issues.run("INSERT INTO issue_event (seq, issue_id, type, at) VALUES (?, 'i-after', 'note', 't')", [id]);
    await dbs.issues.run("DELETE FROM issue_event WHERE seq = 9");
    await auditAsync("system", "test.after", "thing:2", { n: 2 });
    await new AuditStore(dbs.audit, getKeys()).redactFor("p-before");
    await redactFrozenAuditFor("p-before");
    await switched.close(); clearSwitchedStores(); useAuditWriter(null); closeStores();
  }, 300_000);

  afterAll(async () => {
    clearSwitchedStores(); useAuditWriter(null); resetDbForTests();
    for (const d of Object.values(dbs)) await d.close();
    for (const n of Object.values(names)) await admin?.exec(`DROP DATABASE IF EXISTS ${n}`);
    await admin?.close();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses without the read-only window, without --yes, and for unknown stores", async () => {
    expect(await back()).toBe(1);
    expect(lines.at(-1)).toMatch(/window is not on/);
    enterWindow(env);
    expect(await main(["back", "--stores", "identity"], env, log)).toBe(2);
    expect(await back("content")).toBe(2);
    expect(await main(["back", "--yes"], env, log)).toBe(2);
    untouched();
  });

  it("changes nothing when any one store does not fit: behind the release, a table SQLite has not got, a forked audit log", async () => {
    const records = await dbs.survey.all<{ id: string; applied_at: string; checksum: string }>("SELECT id, applied_at, checksum FROM migrations");
    await dbs.survey.run("DELETE FROM migrations");
    expect(await back()).toBe(1);
    expect(lines.at(-1)).toMatch(/survey store is refused.*behind this release/);
    for (const r of records) await dbs.survey.run("INSERT INTO migrations (id, applied_at, checksum) VALUES (?, ?, ?)", [r.id, r.applied_at, r.checksum]);

    await dbs.identity.exec("CREATE TABLE only_in_mysql (id INT PRIMARY KEY); INSERT INTO only_in_mysql VALUES (1)");
    expect(await back()).toBe(1);
    expect(lines.at(-1)).toMatch(/table only_in_mysql has rows in MySQL and no table in SQLite/);
    await dbs.identity.exec("DROP TABLE only_in_mysql");

    // an entry written into the frozen SQLite log that MySQL never had
    const frozen = new DatabaseSync(storeFile("audit"));
    const last = frozen.prepare("SELECT * FROM audit_log ORDER BY seq DESC LIMIT 1").get() as Record<string, string | number>;
    frozen.prepare("UPDATE audit_log SET hash = ? WHERE seq = ?").run("f".repeat(64), last.seq);
    expect(await back()).toBe(1);
    expect(lines.at(-1)).toMatch(/the two logs have forked/);
    frozen.prepare("UPDATE audit_log SET hash = ? WHERE seq = ?").run(last.hash, last.seq);
    frozen.close();

    untouched();
    expect(Object.keys(readStoreMarker(env)).sort()).toEqual(["identity", "issues", "survey"]);
    expect(readCutoverMarker(env)).toBeTruthy();
  });

  it("builds SQLite files with everything written since the switch, keeps the frozen ones, and the application runs on them again", async () => {
    expect(await back(), lines.join("\n")).toBe(0);
    expect(rows("identity", "SELECT person_id FROM sessions")).toEqual([{ person_id: "p-after" }]); // the deletion stays a deletion
    expect(rows("issues", "SELECT id FROM issue ORDER BY id")).toEqual([{ id: "i-after" }, { id: "i-before" }]);
    const log_ = rows("audit", "SELECT action, redacted FROM audit_log ORDER BY seq");
    expect(log_.map((r) => r.action)).toContain("test.after");
    expect(log_.find((r) => r.action === "test.before")).toMatchObject({ redacted: 1 });
    expect(rows("issues", "SELECT seq FROM issue_event")).toEqual([{ seq: 7 }]);
    expect(rows("issues", "SELECT seq FROM sqlite_sequence WHERE name = 'issue_event'")).toEqual([{ seq: 9 }]);
    // the survey triggers are back on the new file
    expect(rows("survey", "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'")[0].n).toBeGreaterThan(10);

    const kept = files().filter((f) => f.includes(".before-rollback-"));
    expect(kept).toHaveLength(6); // four store files, two switch records
    const old = new DatabaseSync(path.join(dir, kept.find((f) => f.startsWith("civic.identity.db"))!), { readOnly: true });
    expect(old.prepare("SELECT person_id FROM sessions").all()).toEqual([{ person_id: "p-before" }]);
    old.close();
    expect(files().filter((f) => f.includes("rollback-new"))).toEqual([]);
    expect(readStoreMarker(env)).toEqual({});
    expect(readCutoverMarker(env)).toBeNull();

    // back on SQLite: no switch setting, the chain verifies and grows, writes land in the files
    leaveWindow(env);
    expect((await enableStores({ env: { PP_STORE_CUTOVER_MARKER: env.PP_STORE_CUTOVER_MARKER } })).switched).toEqual([]);
    migrateCivic();
    audit("system", "test.back", "thing:3");
    expect(verifyAuditChain()).toMatchObject({ ok: true });
    await createSessionAsync("p-back", {});
    expect(identityDb().engine).toBe("sqlite");
    expect(rows("identity", "SELECT person_id FROM sessions ORDER BY person_id")).toEqual([{ person_id: "p-after" }, { person_id: "p-back" }]);

    enterWindow(env);
    expect(await back()).toBe(1);
    expect(lines.at(-1)).toMatch(/no record that identity, issues, survey, audit was switched/);
    leaveWindow(env);
  });
});
