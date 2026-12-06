import crypto from "node:crypto";
import { describe } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** Runs a suite against an empty issues store: SQLite in memory and, with MYSQL_TEST_URL, a throwaway MySQL database. */
export type MakeStore = () => Promise<{ db: Db; done: () => Promise<void> }>;
export function onBothEngines(title: string, tag: string, body: (on: (fn: (db: Db) => Promise<void>) => Promise<void>) => void): void {
  const run = (label: string, make: MakeStore) => describe(`${title} on ${label} ${tag}`, { timeout: 60_000 }, () => body(async (fn) => { const h = await make(); try { await fn(h.db); } finally { await h.done(); } }));
  run("sqlite", async () => {
    const db = SqliteDb.open(":memory:");
    const o = issuesSqliteObjects();
    for (const x of [...o.filter((y) => y.type === "table" && y.name !== "migrations" && !y.name.startsWith("sqlite_")), ...o.filter((y) => y.type === "index" && y.tbl_name !== "migrations")]) await db.exec(x.sql);
    return { db, done: () => db.close() };
  });
  const url = process.env.MYSQL_TEST_URL;
  if (!url) return;
  run("mysql", async () => {
    const name = "pp_dev2_is_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(url);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(url, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
