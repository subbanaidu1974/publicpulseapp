import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { audit, getDb, migrate, resetDbForTests } from "../../server/civic/core";
import { createBackup, restoreDrill } from "../../server/civic/backup";
import { planAuditBackup } from "../../server/data/auditBackupPlan";

/** S-253: a civic backup taken after the audit cutover must say its audit file is frozen and must not pass quietly without the live audit database. */
let dir: string;
const KEY = crypto.randomBytes(32);
const envSave = { ...process.env };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-abp-"));
  process.env.CIVIC_DB = path.join(dir, "civic.db");
  resetDbForTests();
  migrate();
  getDb().prepare("INSERT INTO persons (id, created_at, eligible_from) VALUES ('p1', '2026-01-01', '2026-01-01')").run();
  audit("system", "test.one", "obj:1", { a: 1 });
});
afterEach(() => { resetDbForTests(); process.env = { ...envSave }; fs.rmSync(dir, { recursive: true, force: true }); });

describe("planAuditBackup", () => {
  it("asks for nothing while the audit log is still the SQLite file", () => {
    expect(planAuditBackup({})).toEqual({ moved: false, problems: [] });
    expect(planAuditBackup({ PP_AUDIT_STORE: "sqlite" })).toEqual({ moved: false, problems: [] });
  });
  it("after the cutover it names the audit database and needs the MySQL backup login", () => {
    const ok = planAuditBackup({ PP_AUDIT_STORE: "data", PP_DB_AUDIT_URL: "mysql://app:secret-pw@db:3306/pp_audit", MYSQL_BACKUP_URL: "mysql://bk:pw2@db:3306" });
    expect(ok).toEqual({ moved: true, database: "pp_audit", problems: [] });
    const noLogin = planAuditBackup({ PP_AUDIT_STORE: "data", PP_DB_AUDIT_URL: "mysql://app:secret-pw@db:3306/pp_audit" });
    expect(noLogin.problems.join(" ")).toMatch(/MYSQL_BACKUP_URL/);
    expect(planAuditBackup({ PP_AUDIT_STORE: "data", PP_DB_AUDIT_URL: "mysql://app:secret-pw@db:3306/pp_audit" }, { civicOnly: true }).problems).toEqual([]);
  });
  it("reports a missing or unusable audit URL without echoing any part of it", () => {
    expect(planAuditBackup({ PP_AUDIT_STORE: "data", MYSQL_BACKUP_URL: "mysql://bk:pw@db" }).problems.join(" ")).toMatch(/PP_DB_AUDIT_URL is not set/);
    const bad = planAuditBackup({ PP_AUDIT_STORE: "data", PP_DB_AUDIT_URL: "mysql://app:secret-pw@db/bad name;drop", MYSQL_BACKUP_URL: "mysql://bk:pw@db" });
    expect(bad.problems.join(" ")).toMatch(/does not name a usable database/);
    expect(JSON.stringify(bad)).not.toContain("secret-pw");
  });
  it("treats an unknown PP_AUDIT_STORE as a problem, not as sqlite", () => {
    const p = planAuditBackup({ PP_AUDIT_STORE: "mysql" });
    expect(p.moved).toBe(false);
    expect(p.problems).toHaveLength(1);
  });
});

describe("backup set after the cutover", () => {
  it("marks the manifest and the restore drill reports that the audit file is frozen; a normal set is unchanged", () => {
    const plain = createBackup({ dir: path.join(dir, "a"), key: KEY });
    expect(plain.manifest.auditStore).toBeUndefined();
    const plainDrill = restoreDrill({ file: plain.file, key: KEY });
    expect(plainDrill.ok).toBe(true);
    expect(plainDrill.notes).toEqual([]);

    const moved = createBackup({ dir: path.join(dir, "b"), key: KEY, auditMoved: true });
    expect(moved.manifest.auditStore).toBe("moved");
    const drill = restoreDrill({ file: moved.file, key: KEY });
    expect(drill.ok).toBe(true); // the frozen chain still verifies on its own
    expect(drill.notes).toHaveLength(1);
    expect(drill.notes[0]).toMatch(/FROZEN/);
    expect(drill.notes[0]).toMatch(/MySQL dump/);
  });
});
