import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { LexiconChanges } from "../../server/data/repos/lexiconChanges";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** Lexicon change proposals on the data layer (S-251). SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const prop = (id: string, o: Record<string, unknown> = {}) => ({ id, op: "add", list: "abuse.en", term: "zorbleflax", proposer_id: "actor-a", note: null as string | null, created_at: "2026-11-29T10:00:00.000Z", ...o });

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`lexicon change repository on ${label} @E2E-276`, { timeout: 60_000 }, () => {
    it("a proposal starts pending with no approvals; approvals, rejection and applying are recorded", async () => {
      const { db, done } = await make();
      try {
        const s = new LexiconChanges(db);
        await s.insert(prop("p1", { term: "చెడ్డమాట", note: "n" }));
        expect(await s.get("p1")).toMatchObject({ id: "p1", status: "pending", approvals: "[]", term: "చెడ్డమాట", note: "n", applied_version: null, decided_at: null });
        await s.setApprovals("p1", ["actor-b"]);
        expect((await s.get("p1"))!.approvals).toBe('["actor-b"]');
        await s.markApplied("p1", ["actor-b", "actor-c"], "2026-11-29T11:00:00.000Z", 7);
        const r = (await s.get("p1"))!;
        expect(r).toMatchObject({ status: "applied", decided_at: "2026-11-29T11:00:00.000Z" });
        expect(r.applied_version).toBe(7);
        await s.insert(prop("p2")); await s.reject("p2", "actor-b", "2026-11-29T12:00:00.000Z");
        expect(await s.get("p2")).toMatchObject({ status: "rejected", rejected_by: "actor-b" });
        expect(await s.get("nope")).toBeUndefined();
        await expect(s.insert(prop("p1"))).rejects.toMatchObject({ kind: "unique" });
      } finally { await done(); }
    });
    it("list is newest first and can be filtered by status; pending is per operation and list", async () => {
      const { db, done } = await make();
      try {
        const s = new LexiconChanges(db);
        await s.insert(prop("a", { created_at: "2026-11-29T10:00:00.000Z" }));
        await s.insert(prop("b", { created_at: "2026-11-29T11:00:00.000Z", op: "retire", term: "old" }));
        await s.insert(prop("c", { created_at: "2026-11-29T12:00:00.000Z", list: "abuse.te" }));
        await s.reject("c", "actor-b", "2026-11-29T13:00:00.000Z");
        expect((await s.list()).map((x) => x.id)).toEqual(["c", "b", "a"]);
        expect((await s.list("pending")).map((x) => x.id)).toEqual(["b", "a"]);
        expect((await s.pending("add", "abuse.en")).map((x) => x.id)).toEqual(["a"]);
        expect(await s.pending("add", "abuse.te")).toEqual([]);
      } finally { await done(); }
    });
    it("two reviewers approving at once in a locked transaction both get recorded", async () => {
      const { db, done } = await make();
      try {
        await new LexiconChanges(db).insert(prop("p1"));
        const approve = (who: string) => db.tx(async (tx) => {
          const s = new LexiconChanges(tx);
          const r = (await s.get("p1", true))!;
          const list = JSON.parse(r.approvals) as string[]; list.push(who);
          await s.setApprovals("p1", list);
        });
        await Promise.all([approve("x"), approve("y"), approve("z")]);
        expect((JSON.parse((await new LexiconChanges(db).get("p1"))!.approvals) as string[]).sort()).toEqual(["x", "y", "z"]);
      } finally { await done(); }
    });
  });
}

suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => x.tbl_name === "lexicon_change");
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_lx_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
