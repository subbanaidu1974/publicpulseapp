import crypto from "node:crypto";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { MysqlDb, SqliteDb, migrate, parseMysqlUrl, type Db } from "../../server/data";
import { identityMysqlMigrations } from "../../server/data/schema/identity";

/** A fresh, empty identity schema for a repository test: in-memory SQLite, or a throw-away database on MYSQL_TEST_URL (dropped by `done`). */
export interface TestDb { db: Db; done: () => Promise<void> }

export async function sqliteIdentity(): Promise<TestDb> {
  const db = SqliteDb.open(":memory:");
  const objects = identitySqliteObjects().filter((o) => !o.name.startsWith("sqlite_") && o.name !== "migrations");
  for (const o of [...objects.filter((x) => x.type === "table"), ...objects.filter((x) => x.type === "index")]) await db.exec(o.sql);
  return { db, done: () => db.close() };
}

export async function mysqlIdentity(url: string, prefix = "pp_dev1_id_"): Promise<TestDb> {
  const c = parseMysqlUrl(url);
  const server = { host: c.host, port: c.port, user: c.user, password: c.password };
  const name = prefix + crypto.randomBytes(5).toString("hex");
  const admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 1 });
  await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const db = new MysqlDb({ ...server, database: name, poolSize: 4 });
  await migrate(db, identityMysqlMigrations(), { lockName: name });
  return { db, done: async () => { await db.close(); await admin.run(`DROP DATABASE ${name}`); await admin.close(); } };
}
