import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { IvrCalls, type CallRow } from "../../server/data/repos/ivrCalls";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** IVR call state on the data layer (S-251): rows survive restarts and expire. SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const call = (id: string, o: Partial<CallRow> = {}): CallRow => ({
  call_id: id, phone_enc: "enc-phone-" + id, state: "welcome", category: null, reference_id: null, last_ref: null, adults_enc: null, person_enc: null, person_keys: null,
  needs_pin: 0, verified: 0, turns: 0, created_at: 1_700_000_000_000, expires_at: 1_700_000_900_000, dialect: null, ...o,
});

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`ivr call repository on ${label} @E2E-274`, { timeout: 60_000 }, () => {
    it("a saved call is found with numbers as numbers; a repeat save changes its state but never its phone, creation or expiry", async () => {
      const { db, done } = await make();
      try {
        const s = new IvrCalls(db);
        await s.save(call("c1"));
        const r = (await s.row("c1"))!;
        expect(r).toMatchObject({ call_id: "c1", state: "welcome", needs_pin: 0, verified: 0, turns: 0, created_at: 1_700_000_000_000, expires_at: 1_700_000_900_000 });
        expect([typeof r.created_at, typeof r.expires_at, typeof r.turns]).toEqual(["number", "number", "number"]);
        await s.save(call("c1", { state: "category", turns: 3, verified: 1, needs_pin: 1, category: "roads", dialect: "తెలుగు", phone_enc: "changed", created_at: 5, expires_at: 6 }));
        expect(await s.row("c1")).toMatchObject({ state: "category", turns: 3, verified: 1, needs_pin: 1, category: "roads", dialect: "తెలుగు", phone_enc: "enc-phone-c1", created_at: 1_700_000_000_000, expires_at: 1_700_000_900_000 });
        expect(await s.row("nope")).toBeUndefined();
      } finally { await done(); }
    });
    it("two saves of the same new call at once leave one row", async () => {
      const { db, done } = await make();
      try {
        const s = new IvrCalls(db);
        await Promise.all(Array.from({ length: 6 }, (_, i) => s.save(call("c1", { turns: i }))));
        expect((await db.all("SELECT call_id FROM ivr_call")).length).toBe(1);
      } finally { await done(); }
    });
    it("delete removes one call; prune removes only calls expired by the given time", async () => {
      const { db, done } = await make();
      try {
        const s = new IvrCalls(db);
        await s.save(call("a", { expires_at: 100 })); await s.save(call("b", { expires_at: 200 })); await s.save(call("c", { expires_at: 300 }));
        await s.delete("c");
        expect(await s.row("c")).toBeUndefined();
        expect(await s.prune(100)).toBe(1); // expires_at <= now
        expect(await s.row("a")).toBeUndefined(); expect(await s.row("b")).toBeDefined();
        expect(await s.prune(100)).toBe(0);
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => x.tbl_name === "ivr_call");
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_iv_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
