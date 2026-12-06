import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { OfficerRoles } from "../../server/data/repos/officerRole";
import { identityMysqlMigrations } from "../../server/data/schema/identity";

/** The issues module's local officer claim table (identity store) on the data layer (S-251). */
function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`officer claim repository on ${label} @E2E-325`, { timeout: 60_000 }, () => {
    it("stores one claim per person and role, replaces it, and erases a person's claims", async () => {
      const { db, done } = await make();
      try {
        const s = new OfficerRoles(db);
        await s.put({ person_id: "p", role: "officer", department: "Water", jurisdiction_lgd: "M1", label: "a" });
        await s.put({ person_id: "p", role: "officer", department: null, jurisdiction_lgd: null, label: "b" });
        await s.put({ person_id: "p", role: "moderator", department: null, jurisdiction_lgd: null, label: "m" });
        expect(await s.get("p", "officer")).toMatchObject({ department: null, jurisdiction_lgd: null, label: "b" });
        await s.erase("p");
        expect(await s.get("p", "officer")).toBeUndefined();
        expect(await s.get("p", "moderator")).toBeUndefined();
      } finally { await done(); }
    });
  });
}
suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  for (const x of identitySqliteObjects().filter((o) => o.tbl_name === "officer_role" && o.type === "table")) await db.exec(x.sql);
  return { db, done: () => db.close() };
});
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev2_or_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, identityMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
