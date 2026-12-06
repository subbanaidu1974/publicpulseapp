import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { MysqlDb, SqliteDb, parseMysqlUrl, type Db } from "../../server/data";
import { JOB_SCHEMAS, formatJob, runMigrationJob, type JobSchema } from "../../server/data/migrateJob";
import { main } from "../../scripts/db-migrate";

/** The migration job of a deploy (S-275). SQLite part always; the MySQL part (the advisory lock with two jobs at once) when MYSQL_TEST_URL is set. */
const sharedSchema = (): JobSchema => JOB_SCHEMAS.find((s) => s.name === "shared")!;
const mem = () => SqliteDb.open(":memory:");
const ids = (s: JobSchema) => s.migrations().map((m) => m.id);

describe("migration job on SQLite (S-275) @E2E-356", () => {
  it("applies every migration of the databases that have one for this engine, once, and a second run finds nothing to do", async () => {
    const targets = [{ name: "shared", db: mem() }, { name: "history", db: mem() }, { name: "content", db: mem() }];
    const first = await runMigrationJob(targets);
    expect(first.ok).toBe(true);
    expect(first.reports.map((r) => r.name)).toEqual(["shared", "content", "history"]); // schema order, not the order given
    expect(first.reports.find((r) => r.name === "shared")!.applied).toEqual(ids(sharedSchema()));
    const second = await runMigrationJob(targets);
    expect(second.reports.every((r) => r.applied.length === 0)).toBe(true);
    expect(formatJob(second)).toContain("shared: up to date");
    for (const t of targets) await t.db.close();
  });

  it("--status looks without applying, names what is pending, and sees drift in an applied migration", async () => {
    const db = mem();
    const before = await runMigrationJob([{ name: "shared", db }], { statusOnly: true });
    expect(before.reports[0].pending).toEqual(ids(sharedSchema()));
    expect(await db.all("SELECT name FROM sqlite_master WHERE name = 'job_lease'")).toEqual([]);
    await runMigrationJob([{ name: "shared", db }]);
    const after = await runMigrationJob([{ name: "shared", db }], { statusOnly: true });
    expect(after.reports[0]).toMatchObject({ pending: [], drift: [] });
    await db.run("UPDATE migrations SET checksum = ? WHERE id = ?", ["0".repeat(64), "shared_001_job_lease"]);
    const drifted = await runMigrationJob([{ name: "shared", db }]);
    expect(drifted.ok).toBe(false);
    expect(drifted.reports[0].error).toMatch(/migration drift.*shared_001_job_lease/);
    expect(formatJob(await runMigrationJob([{ name: "shared", db }], { statusOnly: true }), true)).toContain("DRIFT shared_001_job_lease");
    await db.close();
  });

  it("stops at the first failure, says which migration failed, and does not touch the databases after it", async () => {
    const bad: JobSchema = { name: "shared", migrations: () => [{ id: "t_001", sql: "CREATE TABLE ok_table (a INTEGER)" }, { id: "t_002", sql: "THIS IS NOT SQL" }] };
    const never: JobSchema = { name: "history", migrations: () => [{ id: "h_001", sql: "CREATE TABLE never_made (a INTEGER)" }] };
    const a = mem(), b = mem();
    const r = await runMigrationJob([{ name: "shared", db: a }, { name: "history", db: b }], { schemas: [bad, never] });
    expect(r.ok).toBe(false);
    expect(r.reports[0].error).toMatch(/migration t_002 failed/);
    expect(r.reports[1].error).toBe("not run: shared failed");
    expect(await b.all("SELECT name FROM sqlite_master WHERE name = 'never_made'")).toEqual([]);
    // t_001 stayed applied (SQLite rolls one migration back; the earlier one is committed), so a fixed t_002 runs on the next job
    const fixed: JobSchema = { name: "shared", migrations: () => [{ id: "t_001", sql: "CREATE TABLE ok_table (a INTEGER)" }, { id: "t_002", sql: "CREATE TABLE two (a INTEGER)" }] };
    expect((await runMigrationJob([{ name: "shared", db: a }], { schemas: [fixed] })).reports[0].applied).toEqual(["t_002"]);
    await a.close(); await b.close();
  });

  it("refuses a database name it does not know, before running anything", async () => {
    await expect(runMigrationJob([{ name: "nope", db: mem() }])).rejects.toThrow(/no schema called "nope"/);
  });

  it("the script: usage errors exit 2 and print no secret; with nothing configured it does nothing", async () => {
    const out: string[] = [];
    const say = (s: string) => out.push(s);
    expect(await main(["--status", "--wrong"], {}, say)).toBe(2);
    expect(await main(["--only", "nope"], {}, say)).toBe(2);
    expect(await main([], {}, say)).toBe(2);
    expect(out.join("\n")).toContain("skipped (PP_MIGRATE_IDENTITY_URL is not set)");
    expect(await main(["--only", "shared"], {}, say)).toBe(2);
    expect(await main([], { PP_MIGRATE_SHARED_URL: "http://not-mysql/x" }, say)).toBe(2);
    // an unreachable server: exit 1 (that database could not be migrated), and the password in the URL is not echoed
    out.length = 0;
    expect(await main(["--only", "shared"], { PP_MIGRATE_SHARED_URL: "mysql://migrator:s3cretpw@127.0.0.1:1/nodb" }, say)).toBe(1);
    expect(out.join("\n")).not.toContain("s3cretpw");
  }, 30_000);
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  describe("migration job on MySQL (S-275) @E2E-356", { timeout: 120_000 }, () => {
    it("two jobs started together apply each migration exactly once; a third finds nothing to do and --status exits 0", async () => {
      const name = "pp_dev4_" + crypto.randomBytes(5).toString("hex");
      const u = parseMysqlUrl(URL_);
      const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
      const open = (): Db => new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 3 });
      try {
        await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
        const a = open(), b = open();
        const [ra, rb] = await Promise.all([runMigrationJob([{ name: "shared", db: a }]), runMigrationJob([{ name: "shared", db: b }])]);
        expect(ra.ok && rb.ok, JSON.stringify([ra, rb])).toBe(true);
        const applied = [...ra.reports[0].applied, ...rb.reports[0].applied].sort();
        expect(applied).toEqual(ids(sharedSchema()).sort()); // each once: the second job waited for the lock and found nothing left
        expect((await runMigrationJob([{ name: "shared", db: a }])).reports[0].applied).toEqual([]);
        expect((await runMigrationJob([{ name: "shared", db: a }], { statusOnly: true })).reports[0].pending).toEqual([]);
        await a.close(); await b.close();
        const urlWithDb = `mysql://${encodeURIComponent(u.user)}:${encodeURIComponent(u.password)}@${u.host}:${u.port}/${name}`;
        expect(await main(["--status", "--only", "shared"], { PP_MIGRATE_SHARED_URL: urlWithDb }, () => undefined)).toBe(0);
      } finally { await root.query(`DROP DATABASE IF EXISTS ${name}`); await root.end(); }
    });
  });
}
