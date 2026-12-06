import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { afterEach, describe, expect, it } from "vitest";
import { MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { dbMetricLines, observeDb, resetDbStatsForTests, scrubSql, slowQueryMs, type SlowQuery } from "../../server/data/observe";
import { setLogSink } from "../../server/obs";

/** Slow query log and counters around `Db` (S-267). SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
afterEach(() => { resetDbStatsForTests(); setLogSink(() => undefined); });

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`observed database on ${label} @E2E-334`, { timeout: 60_000 }, () => {
    it("behaves like the database it wraps and logs slow calls without parameters or literals", async () => {
      const { db, done } = await make();
      try {
        await db.exec("CREATE TABLE t (id VARCHAR(40) NOT NULL PRIMARY KEY, note VARCHAR(80) NOT NULL, n INTEGER NOT NULL)");
        let clock = 0;
        const slow: SlowQuery[] = [];
        // every call "takes" 40 ms on this clock
        const o = observeDb(db, { store: "t", slowMs: 25, now: () => (clock += 40), onSlow: (q) => slow.push(q) });
        await o.run("INSERT INTO t (id, note, n) VALUES (?, ?, 7)", ["secret-id", "secret note"]);
        await o.upsert("t", { id: "b", note: "another secret", n: 1 }, ["id"]);
        expect(await o.get<{ note: string }>("SELECT note FROM t WHERE id = ? AND note <> 'literal secret'", ["secret-id"])).toEqual({ note: "secret note" });
        await o.tx(async (t) => {
          await t.run("UPDATE t SET n = n + 1 WHERE id = ?", ["b"]);
          await t.tx(async (u) => { await u.all(u.forUpdate("SELECT id FROM t WHERE n > 100"), []); });
        });
        await expect(o.run("INSERT INTO t (id, note, n) VALUES (?, ?, ?)", ["b", "dup secret", 1])).rejects.toMatchObject({ kind: "unique" });
        expect(Number((await o.get<{ n: number }>("SELECT n FROM t WHERE id = ?", ["b"]))!.n)).toBe(2);

        expect(slow).toHaveLength(7);
        const text = JSON.stringify(slow);
        expect(text).not.toContain("secret");
        expect(slow[0]).toEqual({ store: "t", ms: 40, sql: "INSERT INTO t (id, note, n) VALUES (?, ?, ?)" });
        expect(slow[1].sql).toBe("upsert t (id, note, n)");
        expect(slow[2].sql).toBe("SELECT note FROM t WHERE id = ? AND note <> ?");
        expect(slow[4].sql).toMatch(/^SELECT id FROM t WHERE n > \?/);
        const m = dbMetricLines().join("\n");
        expect(m).toContain('pulse_db_queries_total{store="t"} 7');
        expect(m).toContain('pulse_db_slow_queries_total{store="t"} 7');
        expect(m).toContain('pulse_db_query_errors_total{store="t",kind="unique"} 1');
      } finally { await done(); }
    });

    it("logs nothing under the threshold, and a rolled back transaction stays rolled back", async () => {
      const { db, done } = await make();
      const lines: string[] = [];
      setLogSink((l) => lines.push(l));
      try {
        await db.exec("CREATE TABLE r (id INTEGER NOT NULL PRIMARY KEY)");
        const o = observeDb(db, { store: "r", slowMs: 60_000 });
        await expect(o.tx(async (t) => { await t.run("INSERT INTO r (id) VALUES (?)", [1]); throw new Error("stop"); })).rejects.toThrow("stop");
        expect(await o.all("SELECT id FROM r")).toEqual([]);
        expect(lines).toEqual([]);
        const logged = observeDb(db, { store: "r", slowMs: 1, now: (() => { let c = 0; return () => (c += 5); })() });
        await logged.all("SELECT id FROM r WHERE id = ?", [987654321]);
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", msg: "slow query", store: "r", ms: 5, sql: "SELECT id FROM r WHERE id = ?" });
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => { const db = SqliteDb.open(":memory:"); return { db, done: () => db.close() }; });
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) suite("mysql", async () => {
  const name = "pp_dev2_ob_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(URL_);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const db = new MysqlDb({ ...u, database: name, poolSize: 2 });
  return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
});

describe("slow query settings @E2E-334", () => {
  it("defaults to 500 ms, accepts 0 for off, and ignores nonsense", () => {
    expect(slowQueryMs({})).toBe(500);
    expect(slowQueryMs({ CIVIC_SLOW_QUERY_MS: "50" })).toBe(50);
    expect(slowQueryMs({ CIVIC_SLOW_QUERY_MS: "0" })).toBe(0);
    expect(slowQueryMs({ CIVIC_SLOW_QUERY_MS: "soon" })).toBe(500);
  });
  it("masks literals but keeps names that contain digits", () => {
    expect(scrubSql("SELECT a1 FROM table_2\n WHERE x = 'it''s' AND y = \"q\" AND z = 3.5 AND w = 0xFF LIMIT 10"))
      .toBe("SELECT a1 FROM table_2 WHERE x = ? AND y = ? AND z = ? AND w = ? LIMIT ?");
    expect(scrubSql("x".repeat(1000))).toHaveLength(300);
  });
});
