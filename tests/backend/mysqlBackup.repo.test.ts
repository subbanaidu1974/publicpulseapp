import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mysqlTools, parseLogin } from "../../server/shared/mysqlBackup";
import { openServer, runDrill } from "../../server/shared/mysqlDrill";

/**
 * The drill against a real MySQL 8.4 with its real mysqldump and mysql (S-273), on synthetic data in databases it creates and drops. Needs
 * MYSQL_TEST_URL and a way to run the tools: MYSQL_TEST_CONTAINER (docker exec) names the container of that server, e.g. pp-mysql.
 */
const URL_ = process.env.MYSQL_TEST_URL, CONTAINER = process.env.MYSQL_TEST_CONTAINER;

if (URL_ && CONTAINER) describe("MySQL backup and restore drill @E2E-337", { timeout: 300_000 }, () => {
  const login = parseLogin(URL_);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbk-real-"));
  const prefix = "pp_dev2_";
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("restores an encrypted dump with identical rows and content, rolls forward only where mysqlbinlog exists, and drops its databases", async () => {
    const tools = mysqlTools(login, CONTAINER);
    const r = await runDrill({ login, tools, dir, key: crypto.randomBytes(32), prefix, rows: 1500 });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.dumpBytes).toBeGreaterThan(100_000);
    const manifest = fs.readdirSync(dir).find((f) => f.endsWith(".manifest.json"))!;
    const set = JSON.parse(fs.readFileSync(path.join(dir, manifest), "utf8"));
    expect(set.databases[0].binlog.position).toBeGreaterThan(0);
    expect(set.databases[0].tables.map((t: { table: string; rows: number }) => [t.table, t.rows])).toEqual([["drill_blob", 2], ["drill_event", 1500], ["drill_item", 1500]]);
    expect(r.pointInTime.ran).toBe(await tools.has("mysqlbinlog"));
    const admin = openServer(login, "mysql");
    try {
      expect(await admin.all("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'pp\\_dev2\\_drill\\_%'")).toEqual([]);
    } finally { await admin.close(); }
  });
});

describe("MySQL tool names @E2E-337", () => {
  it("refuses a container name that is not one", () => {
    expect(() => mysqlTools(parseLogin("mysql://u:p@127.0.0.1:3307"), "x; rm -rf /")).toThrow(/unsafe container/);
    expect(() => parseLogin("http://u:p@h")).toThrow(/mysql:\/\//);
  });
});
