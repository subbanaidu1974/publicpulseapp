/**
 * What a civic backup must also do once the audit log has moved to the data layer (S-253).
 *
 * `server/civic/backup.ts` snapshots the four SQLite store files. After `PP_AUDIT_STORE=data` the live audit log is a MySQL database
 * (`PP_DB_AUDIT_URL`) and the SQLite audit file is frozen, so a backup of the four files alone silently leaves the live log out. This module
 * decides, from the environment only (no connection is made), whether the live audit database must be dumped as well and which database that is.
 *
 * Problems name variables, never values: the URLs carry passwords.
 */
import { auditStoreModeFromEnv } from "../civic/core/auditSwitch";
import { databaseName } from "../shared/mysqlBackup";

export interface AuditBackupPlan {
  /** the audit log lives in the data layer, so the SQLite audit file in a backup set is frozen */
  moved: boolean;
  /** the MySQL database to dump, when it could be worked out */
  database?: string;
  /** why the live audit log cannot be backed up with this environment (empty when it can, or when nothing has moved) */
  problems: string[];
}

export function planAuditBackup(env: NodeJS.ProcessEnv = process.env, opts: { civicOnly?: boolean } = {}): AuditBackupPlan {
  let mode: "sqlite" | "data";
  try { mode = auditStoreModeFromEnv(env); } catch { return { moved: false, problems: ["PP_AUDIT_STORE is not a known value, so it is unclear where the audit log lives"] }; }
  if (mode !== "data") return { moved: false, problems: [] };
  const problems: string[] = [];
  let database: string | undefined;
  const url = env.PP_DB_AUDIT_URL;
  if (!url) problems.push("PP_DB_AUDIT_URL is not set, so the audit database is unknown");
  else {
    try { database = databaseName(new URL(url).pathname.replace(/^\//, "")); } catch { problems.push("PP_DB_AUDIT_URL does not name a usable database"); }
  }
  if (!opts.civicOnly && !env.MYSQL_BACKUP_URL) problems.push("MYSQL_BACKUP_URL is not set, so nothing can dump the live audit database");
  return { moved: true, database, problems };
}
