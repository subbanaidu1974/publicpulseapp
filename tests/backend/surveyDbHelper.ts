import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { surveyMysqlDdl } from "../../scripts/survey-schema-lib";
import { migrate, MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { surveyMysqlMigrations } from "../../server/data/schema/survey";
import { getStore } from "../../server/civic/core/stores";

export const MYSQL_URL = process.env.MYSQL_TEST_URL;
export interface Handle { db: Db; done: () => Promise<void> }

/** A throwaway MySQL database with the survey schema; dropped by done(). */
export async function mysqlSurvey(): Promise<Handle> {
  const name = "pp_dev3_sv_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(MYSQL_URL!);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const db = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!, name), poolSize: 4 });
  const done = async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); };
  try { await migrate(db, surveyMysqlMigrations(surveyMysqlDdl())); } catch (e) { await done(); throw e; }
  return { db, done };
}

/** A fresh private SQLite database with the survey schema as the code creates it. */
export async function sqliteSurvey(): Promise<Handle> {
  const db = SqliteDb.open(":memory:");
  surveyMysqlDdl(); // migrates the legacy SQLite survey store
  const objects = getStore("survey").prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END").all() as { sql: string }[];
  for (const o of objects) await db.exec(o.sql + ";");
  return { db, done: () => db.close() };
}
