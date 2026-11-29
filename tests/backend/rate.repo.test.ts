import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { RateStore } from "../../server/data/repos/rate";
import { identityMysqlMigrations } from "../../server/data/schema/identity";

/** The persisted rate limiter on the data layer (S-250): SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const MIN = 60_000;

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`rate limiter on ${label} @E2E-264`, { timeout: 60_000 }, () => {
    it("allows up to the limit inside the window, refuses the next, and lets an old event age out", async () => {
      const { db, done } = await make();
      try {
        const s = new RateStore(db);
        const t0 = 1_800_000_000_000;
        expect([await s.allow("k", 3, 10 * MIN, t0), await s.allow("k", 3, 10 * MIN, t0 + 1), await s.allow("k", 3, 10 * MIN, t0 + 2)]).toEqual([true, true, true]);
        expect(await s.allow("k", 3, 10 * MIN, t0 + 3)).toBe(false);
        expect(await s.count("k", 10 * MIN, t0 + 3)).toBe(3); // a refusal records nothing
        expect(await s.allow("k", 3, 10 * MIN, t0 + 10 * MIN + 1)).toBe(true); // the first event has aged out
        expect(typeof (await s.count("k", 10 * MIN, t0 + 10 * MIN + 1))).toBe("number");
      } finally { await done(); }
    });
    it("retention removes events older than the cut-off and keeps newer ones", async () => {
      const { db, done } = await make();
      try {
        const s = new RateStore(db);
        await db.run("INSERT INTO rate_events (`key`, ts) VALUES ('k1', 1000), ('k1', 5000), ('k2', 2000), ('k2', 9000)");
        expect(await s.purgeBefore(5000)).toBe(2); // strictly older
        expect(await s.count("k1", 100000, 5001)).toBe(1);
        expect(await s.count("k2", 100000, 9001)).toBe(1);
        expect(await s.purgeBefore(5000)).toBe(0);
      } finally { await done(); }
    });
    it("keys are independent, a count records nothing, and reset forgets one key only", async () => {
      const { db, done } = await make();
      try {
        const s = new RateStore(db);
        const t = 1_800_000_000_000;
        await s.allow("a", 1, MIN, t); await s.allow("b", 1, MIN, t);
        expect(await s.allow("a", 1, MIN, t + 1)).toBe(false);
        expect(await s.count("a", MIN, t + 1)).toBe(1);
        expect(await s.count("zzz", MIN, t)).toBe(0);
        await s.reset("a");
        expect(await s.allow("a", 1, MIN, t + 2)).toBe(true);
        expect(await s.allow("b", 1, MIN, t + 2)).toBe(false);
      } finally { await done(); }
    });
    it("a record-only use (a huge limit) always counts, and a limit of one takes one winner among simultaneous requests", async () => {
      const { db, done } = await make();
      try {
        const s = new RateStore(db);
        const t = 1_800_000_000_000;
        for (let i = 0; i < 4; i++) expect(await s.allow("rec", Number.MAX_SAFE_INTEGER, MIN, t + i)).toBe(true);
        expect(await s.count("rec", MIN, t + 5)).toBe(4);
        const wins = await Promise.all(Array.from({ length: 8 }, () => s.allow("race", 1, MIN, t)));
        expect(wins.filter(Boolean)).toHaveLength(1);
        const wins3 = await Promise.all(Array.from({ length: 10 }, () => s.allow("race3", 3, MIN, t)));
        expect(wins3.filter(Boolean)).toHaveLength(3);
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = identitySqliteObjects().filter((x) => x.tbl_name === "rate_events");
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_rt_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 8 });
    await migrate(db, identityMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
