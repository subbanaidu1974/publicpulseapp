/**
 * Lists backups of the frozen SQLite audit file that still hold a person the live audit log has erased (S-253). Read-only: nothing is deleted.
 *   PP_DB_AUDIT_URL=mysql://... [PP_DB_AUDIT_PASSWORD=...] CIVIC_BACKUP_KEY=... npx tsx scripts/audit-backup-scan.ts [--dir data/backups] [--json out.json]
 * Exit 0 when no backup is exposed, 4 when at least one is (expire them or re-apply the erasure before any restore: docs/backend/AUDIT_STORE.md), 1 on failure.
 * The live log is read through PP_DB_AUDIT_URL (the application user is enough). Prints seq numbers and counts only.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { resolveBackupKey } from "../server/civic/backup";
import { MysqlDb, mysqlConfigFromEnv } from "../server/data";
import { redactedSeqs, scanFrozenBackups } from "../server/data/auditBackupScan";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main(): Promise<number> {
  const cfg = mysqlConfigFromEnv("audit", process.env);
  if (!cfg) throw new Error("PP_DB_AUDIT_URL is not set: the live audit log says which rows were erased");
  const live = new MysqlDb({ ...cfg, poolSize: 1 });
  try {
    const erased = await redactedSeqs(live);
    const dir = path.resolve(arg("dir") || process.env.CIVIC_BACKUP_DIR || "data/backups");
    const rows = await scanFrozenBackups({ dir, key: resolveBackupKey(), erased });
    const exposed = rows.filter((r) => r.exposed > 0);
    console.log(JSON.stringify({ dir, erasedRowsInLiveLog: erased.length, backups: rows.length, exposedBackups: exposed.length, rows }, null, 2));
    if (arg("json")) fs.writeFileSync(arg("json")!, JSON.stringify(rows, null, 2) + "\n");
    if (rows.some((r) => r.error)) return 1;
    return exposed.length ? 4 : 0;
  } finally { await live.close().catch(() => undefined); }
}
main().then((c) => { process.exitCode = c; }, (e) => { console.error("audit-backup-scan: FAILED:", (e as Error).message); process.exitCode = 1; });
