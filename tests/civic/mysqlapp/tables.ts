import type { Db } from "../../../server/data";

/** The tables of a store, on either engine. */
export async function tableNames(db: Db): Promise<string[]> {
  const sql = db.engine === "sqlite" ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    : "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name";
  return (await db.all<{ name: string }>(sql)).map((r) => r.name);
}

/** True in the MySQL application run (setup.ts sets it): for the few tests whose subject is the SQLite file or its migrations. */
export const ON_MYSQL = !!process.env.PP_MYSQL_APP;
