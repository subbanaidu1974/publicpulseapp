import crypto from "node:crypto";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesMysqlDdl, issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, parseMysqlUrl, migrate } from "../../server/data";
import { issuesMysqlMigrations, issuesMysqlSqlPath } from "../../server/data/schema/issues";
import { getStore, STORE_TABLES } from "../../server/civic/core/stores";

/** S-251: the MySQL schema of the issues store is generated from the SQLite migrations and must keep the same tables, columns, keys and indexes. */
describe("issues store MySQL schema is current @E2E-272", () => {
  it("server/data/schema/issues.mysql.sql matches what the migrations produce (npm run backend:schema)", () => {
    expect(fs.readFileSync(issuesMysqlSqlPath, "utf8").replace(/\r\n/g, "\n")).toBe(issuesMysqlDdl());
  });
  it("covers every issues table except the migrations bookkeeping table, and every table the store registry says it owns", () => {
    const tables = issuesSqliteObjects().filter((o) => o.type === "table" && o.name !== "migrations" && !o.name.startsWith("sqlite_")).map((o) => o.name).sort();
    const ddl = issuesMysqlDdl();
    expect([...ddl.matchAll(/CREATE TABLE IF NOT EXISTS `(\w+)`/g)].map((m) => m[1]).sort()).toEqual(tables);
    expect(STORE_TABLES.issues.filter((t) => t !== "migrations" && !tables.includes(t))).toEqual([]);
  });
  it("has the call-state column that is added outside a migration", () => {
    expect(issuesMysqlDdl()).toMatch(/`dialect` MEDIUMTEXT/);
  });
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  describe("issues schema on MySQL 8.4 @E2E-272", { timeout: 60_000 }, () => {
    it("applies once and has the same tables, columns (name and order), nullability, primary keys and indexes as SQLite", async () => {
      const name = "pp_is_" + crypto.randomBytes(5).toString("hex");
      const u = parseMysqlUrl(URL_);
      const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
      await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
      try {
        expect((await migrate(db, issuesMysqlMigrations())).applied).toEqual(["issues_mysql_001_baseline"]);
        expect((await migrate(db, issuesMysqlMigrations())).applied).toEqual([]);
        issuesMysqlDdl(); // migrates the SQLite issues store
        const lite = getStore("issues");
        const liteTables = (lite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('migrations') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
        const myTables = (await db.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name <> 'migrations' ORDER BY table_name")).map((r) => r.n);
        expect(myTables).toEqual(liteTables);
        const problems: string[] = [];
        for (const t of liteTables) {
          const lc = lite.prepare(`PRAGMA table_info(${t})`).all() as { name: string; notnull: number; pk: number }[];
          const mc = await db.all<{ n: string; nullable: string }>("SELECT column_name AS n, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [t]);
          if (lc.map((c) => c.name).join() !== mc.map((c) => c.n).join()) { problems.push(`${t}: columns differ`); continue; }
          for (const c of lc) {
            const m = mc.find((x) => x.n === c.name)!;
            if ((c.notnull === 1 || c.pk > 0) !== (m.nullable === "NO")) problems.push(`${t}.${c.name}: nullability differs`);
          }
          const lpk = lc.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name).join();
          const mpk = (await db.all<{ n: string }>("SELECT column_name AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = 'PRIMARY' ORDER BY seq_in_index", [t])).map((r) => r.n).join();
          if (lpk !== mpk) problems.push(`${t}: primary key ${lpk} vs ${mpk}`);
          const li = (lite.prepare(`PRAGMA index_list(${t})`).all() as { name: string; unique: number; origin: string }[]).filter((i) => i.origin !== "pk")
            .map((i) => `${i.unique ? "U" : "I"}:${(lite.prepare(`PRAGMA index_info(${i.name})`).all() as { name: string }[]).map((c) => c.name).join()}`).sort();
          const rows = await db.all<{ idx: string; uniq: number; col: string }>("SELECT index_name AS idx, non_unique = 0 AS uniq, column_name AS col FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name <> 'PRIMARY' ORDER BY index_name, seq_in_index", [t]);
          const by = new Map<string, { u: boolean; cols: string[] }>();
          for (const r of rows) { const e = by.get(r.idx) ?? { u: Number(r.uniq) === 1, cols: [] }; e.cols.push(r.col); by.set(r.idx, e); }
          const mi = [...by.values()].map((e) => `${e.u ? "U" : "I"}:${e.cols.join()}`).sort();
          if (li.join("|") !== mi.join("|")) problems.push(`${t}: indexes ${li.join("|")} vs ${mi.join("|")}`);
        }
        expect(problems).toEqual([]);
      } finally { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); }
    });
  });
}
