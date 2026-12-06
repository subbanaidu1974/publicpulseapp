import "../server/civic/index"; // registers every migration of every store...
import "../server/people-api"; // ...including the tables registered by modules outside server/civic
import "../server/photo-submissions";
import { ensureIvrCallTable } from "../server/civic/channels/callstore";
import { getStore, migrateStore } from "../server/civic/core/stores";
import { translateSqlite, type SqliteObject } from "../server/data/schema/translate";

/** What SQLite reports for a freshly migrated issues store (in memory under CIVIC_DB=:memory: or vitest). */
export function issuesSqliteObjects(): SqliteObject[] {
  migrateStore("issues");
  ensureIvrCallTable(); // the call store adds its `dialect` column the first time it is used (not in a migration), so touch it to see the real shape
  return getStore("issues").prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL").all() as unknown as SqliteObject[];
}

/** The MySQL DDL for the issues store, derived from the SQLite store the code really creates. */
export function issuesMysqlDdl(): string {
  return translateSqlite(issuesSqliteObjects());
}
