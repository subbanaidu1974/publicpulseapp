import type { Db } from "../../../server/data";

/** The tables of a store, on either engine. */
export async function tableNames(db: Db): Promise<string[]> {
  const sql = db.engine === "sqlite" ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    : "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name";
  return (await db.all<{ name: string }>(sql)).map((r) => r.name);
}

/** True in the MySQL application run (setup.ts sets it): for the few tests whose subject is the SQLite file or its migrations. */
export const ON_MYSQL = !!process.env.PP_MYSQL_APP;

/** The columns of one table: name, declared type and whether it is part of the primary key. */
export async function columns(db: Db, table: string): Promise<{ name: string; type: string; pk: number }[]> {
  if (db.engine === "sqlite") return db.all(`PRAGMA table_info(\`${table}\`)`);
  const rows = await db.all<{ name: string; type: string; k: string }>("SELECT column_name AS name, data_type AS type, column_key AS k FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position", [table]);
  return rows.map((r) => ({ name: r.name, type: r.type, pk: r.k === "PRI" ? 1 : 0 }));
}

/** How many rows hold `needle` in the text form of one column. */
export async function countContaining(db: Db, table: string, column: string, needle: string): Promise<number> {
  const as = db.engine === "mysql" ? "CHAR" : "TEXT";
  return Number((await db.get<{ c: number }>(`SELECT COUNT(*) c FROM \`${table}\` WHERE CAST(\`${column}\` AS ${as}) LIKE ?`, [`%${needle}%`]))!.c);
}

/** A trigger that makes one kind of statement fail, to test rollback. Returns the call that removes it. */
export async function failOn(db: Db, name: string, event: "INSERT" | "UPDATE" | "DELETE", table: string, when?: string): Promise<() => Promise<void>> {
  if (db.engine === "sqlite") await db.exec(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table}${when ? ` WHEN ${when}` : ""} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  else {
    const signal = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'boom'";
    await db.exec(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW ${when ? `BEGIN IF ${when} THEN ${signal}; END IF; END` : signal}`);
  }
  return () => db.exec(`DROP TRIGGER ${name}`);
}
