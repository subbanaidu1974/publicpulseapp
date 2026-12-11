import "../server/civic/index"; // registers every migration of every store...
import "../server/people-api"; // ...including the tables registered by modules outside server/civic
import "../server/photo-submissions";
import { IVR_DIALECT_DDL } from "../server/civic/channels/callstore";
import { getStore, migrateStore } from "../server/civic/core/stores";
import { translateSqlite, type SqliteObject } from "../server/data/schema/translate";

/** What SQLite reports for a freshly migrated issues store (in memory under CIVIC_DB=:memory: or vitest). */
export function issuesSqliteObjects(): SqliteObject[] {
  migrateStore("issues");
  const store = getStore("issues");
  // the call store adds its `dialect` column the first time it is used (not in a migration); add it here the same way to see the real shape
  if (!(store.prepare("PRAGMA table_info(ivr_call)").all() as unknown as { name: string }[]).some((c) => c.name === "dialect")) store.exec(IVR_DIALECT_DDL);
  return store.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL").all() as unknown as SqliteObject[];
}

/** The MySQL DDL for the issues store, derived from the SQLite store the code really creates. */
export function issuesMysqlDdl(): string {
  return translateSqlite(issuesSqliteObjects());
}
