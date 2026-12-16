/**
 * Encrypted online backup of the four civic stores (S-68, S-74): one encrypted file per store plus one manifest. Usage: tsx scripts/backup.ts [--dir data/backups] [--keep 14] [--with-files]
 * --with-files also puts the photos and recordings the rows point to into the set (files-pool/; server/civic/backupFiles.ts). Off by default.
 * After the audit cutover (PP_AUDIT_STORE=data) the SQLite audit file is frozen and the live audit log is a MySQL database: this script then also dumps that
 * database with the MySQL tools (needs MYSQL_BACKUP_URL, optional MYSQL_BACKUP_CONTAINER, MYSQL_BACKUP_DIR) and exits 3 if it cannot, so a backup that leaves the live
 * audit log out never looks successful. --civic-only skips the MySQL dump on purpose (say so in the drill log).
 * Env: CIVIC_DB (or CIVIC_IDENTITY_DB / CIVIC_ISSUES_DB / CIVIC_SURVEY_DB / CIVIC_AUDIT_DB), CIVIC_BACKUP_KEY (required in production), CIVIC_BACKUP_DIR, CIVIC_BACKUP_KEEP. Never prints key material.
 */
import "dotenv/config";
import path from "node:path";
import { migrate } from "../server/civic/core";
import { createBackup, resolveBackupKey } from "../server/civic/backup";
import { requestedStores } from "../server/civic/core/storeSwitch";
import { planAuditBackup } from "../server/data/auditBackupPlan";
import { backupDatabases, mysqlTools, parseLogin } from "../server/shared/mysqlBackup";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const civicOnly = process.argv.includes("--civic-only");

async function main(): Promise<number> {
  let exitCode = 0;
  try {
    const key = resolveBackupKey();
    if (!process.env.CIVIC_BACKUP_KEY) console.warn("backup: CIVIC_BACKUP_KEY not set; using the public DEV key (non-production only, no confidentiality)");
    const dir = path.resolve(arg("dir") || process.env.CIVIC_BACKUP_DIR || "data/backups");
    const keep = Number(arg("keep") || process.env.CIVIC_BACKUP_KEEP) || 14;
    migrate();
    const plan = planAuditBackup(process.env, { civicOnly });
    const r = createBackup({ dir, key, keep, auditMoved: plan.moved, files: process.argv.includes("--with-files") });
    for (const [store, e] of Object.entries(r.manifest.stores)) {
      console.log(`backup: ${store.padEnd(8)} ${e.file} (${e.bytes} bytes, sha256 ${e.sha256.slice(0, 16)}...) rows=${Object.values(e.tables).reduce((a, b) => a + b, 0)}`);
    }
    console.log(r.manifest.files ? `backup: ${r.manifest.files.entries.length} file(s) (photos, recordings)` : "backup: no photos or recordings in this set (--with-files adds them)");
    console.log(`backup: manifest ${path.basename(r.manifestFile)} rotated=${r.rotated.length}`);
    // S-256: a store running on MySQL has a frozen SQLite file, and this script does not dump it (deploy/mysql/dump.sh does). Never a success.
    const moved = requestedStores();
    if (moved.length) { console.error(`backup: the ${moved.join(", ")} store is on MySQL: the file above is FROZEN and the live data is NOT in this backup`); exitCode = 3; }
    if (plan.moved) {
      console.warn("backup: the audit log has moved to the data layer; the audit file above is FROZEN (its head is stale).");
      if (civicOnly) console.warn("backup: --civic-only: the live audit database was NOT dumped.");
      else if (plan.problems.length || !plan.database) {
        plan.problems.forEach((p) => console.error("backup: live audit log NOT backed up: " + p));
        exitCode = 3;
      } else {
        const login = parseLogin(process.env.MYSQL_BACKUP_URL!);
        const m = await backupDatabases({ tools: mysqlTools(login, process.env.MYSQL_BACKUP_CONTAINER || undefined), databases: [plan.database], dir: path.resolve(process.env.MYSQL_BACKUP_DIR || "data/backups/mysql"), key, keep });
        for (const d of m.manifest.databases) console.log(`backup: live audit database ${d.name} ${d.file} (${d.bytes} bytes)`);
      }
    }
  } catch (e) {
    console.error("backup: FAILED:", (e as Error).message);
    process.exit(1);
  }
  return exitCode;
}

main().then((c) => process.exit(c));
