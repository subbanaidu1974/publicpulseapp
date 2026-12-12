import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DevKeyProvider } from "../../server/civic/core";
import { runAuditDrill } from "../../server/data/auditDrill";
import { mysqlTools, parseLogin } from "../../server/shared/mysqlBackup";
import { openServer } from "../../server/shared/mysqlDrill";

/**
 * S-253: backup and restore drill of the MySQL audit store against a real MySQL 8.4 with its real mysqldump, on synthetic entries in databases
 * it creates and drops. Needs MYSQL_TEST_URL and MYSQL_TEST_CONTAINER (docker exec), e.g. pp-mysql.
 */
const URL_ = process.env.MYSQL_TEST_URL, CONTAINER = process.env.MYSQL_TEST_CONTAINER;

if (URL_ && CONTAINER) describe("audit store backup and restore drill on MySQL (S-253) @E2E-303", { timeout: 300_000 }, () => {
  const login = parseLogin(URL_);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-drill-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("restores an identical, verifying chain that keeps erasures and continues, refuses a modified backup, and drops its databases", async () => {
    const r = await runAuditDrill({ login, tools: mysqlTools(login, CONTAINER), dir, key: crypto.randomBytes(32), keys: new DevKeyProvider("test-key-not-a-secret"), prefix: "pp_dev4_", entries: 300 });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(Object.values(r.checks).every(Boolean)).toBe(true);
    expect(Object.keys(r.checks).length).toBeGreaterThanOrEqual(8);
    expect(r.head.seq).toBe(301); // 300 entries and the audit.redact record
    const admin = openServer(login, "mysql");
    try { expect(await admin.all("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'pp\\_dev4\\_auddrill\\_%'")).toEqual([]); }
    finally { await admin.close(); }
  });
});
else describe("audit store backup and restore drill on MySQL (S-253)", () => { it.skip("skipped: set MYSQL_TEST_URL and MYSQL_TEST_CONTAINER", () => undefined); });
