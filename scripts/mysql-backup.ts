/**
 * MySQL backup, restore, point-in-time restore and drill (S-273). Procedure and limits: docs/RUNBOOK.md.
 *
 *   tsx scripts/mysql-backup.ts backup  --databases identity,issues [--dir data/backups/mysql] [--keep 14] [--no-binlog-position]
 *   tsx scripts/mysql-backup.ts verify  --file <set>.manifest.json
 *   tsx scripts/mysql-backup.ts restore --file <set>.manifest.json --database identity --into identity_restored
 *   tsx scripts/mysql-backup.ts pitr    --file <set>.manifest.json --database identity --into identity_restored --until 2026-12-05T10:15:00Z
 *   tsx scripts/mysql-backup.ts drill   --prefix drill_ [--rows 20000]
 *
 * Env: MYSQL_BACKUP_URL (mysql://user:password@host:port, required; or MYSQL_BACKUP_URL_FILE, a file that holds it), MYSQL_BACKUP_CONTAINER (run the MySQL tools with `docker exec` in this
 * container; unset: from PATH), CIVIC_BACKUP_KEY (required in production), MYSQL_BACKUP_DIR (default data/backups/mysql).
 * Exit codes: 0 done; 1 failed; 3 the point-in-time part could not run because mysqlbinlog is missing. Never prints a password or key.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBackupKey } from "../server/civic/backup";
import { readSecret } from "../server/data/secrets";
import { backupDatabases, mysqlTools, parseLogin, readSet, restoreDatabase, restoreToPointInTime, ToolMissing, verifyFile } from "../server/shared/mysqlBackup";
import { binaryLogsOf, createDatabaseOn, openServer, runDrill } from "../server/shared/mysqlDrill";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function need(name: string): string {
  const v = arg(name);
  if (!v || v.startsWith("--")) throw new Error(`--${name} is required`);
  return v;
}

async function main(): Promise<number> {
  const command = process.argv[2];
  if (!["backup", "verify", "restore", "pitr", "drill"].includes(command)) throw new Error("usage: mysql-backup.ts backup|verify|restore|pitr|drill (see the header of this file)");
  const key = resolveBackupKey();
  if (!process.env.CIVIC_BACKUP_KEY) console.warn("mysql-backup: CIVIC_BACKUP_KEY not set; using the public DEV key (non-production only, no confidentiality)");
  if (command === "verify") {
    for (const d of readSet(need("file")).databases) { await verifyFile(need("file"), d.name, key); console.log(`mysql-backup: ${d.name} OK (${d.bytes} bytes)`); }
    return 0;
  }
  const url = readSecret("MYSQL_BACKUP_URL");
  if (!url) throw new Error("MYSQL_BACKUP_URL is required (mysql://user:password@host:port)");
  const login = parseLogin(url);
  const tools = mysqlTools(login, process.env.MYSQL_BACKUP_CONTAINER || undefined);
  const dir = path.resolve(arg("dir") || process.env.MYSQL_BACKUP_DIR || "data/backups/mysql");

  if (command === "drill") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-mysql-drill-"));
    try {
      const r = await runDrill({ login, tools, dir: tmp, key, prefix: need("prefix"), rows: Number(arg("rows")) || undefined });
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) return 1;
      if ("reason" in r.pointInTime) { console.warn("mysql-backup: backup and restore passed; the point-in-time step did NOT run: " + r.pointInTime.reason); return 3; }
      return 0;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  if (command === "backup") {
    const r = await backupDatabases({ tools, databases: need("databases").split(",").map((s) => s.trim()).filter(Boolean), dir, key, keep: Number(arg("keep")) || 14, binlogPosition: !process.argv.includes("--no-binlog-position") });
    for (const d of r.manifest.databases) console.log(`mysql-backup: ${d.name} ${d.file} (${d.bytes} bytes${d.binlog ? `, binary log ${d.binlog.file}:${d.binlog.position}` : ", no binary log position"})`);
    console.log(`mysql-backup: manifest ${path.basename(r.manifestFile)} rotated=${r.rotated.length}`);
    return 0;
  }
  const admin = openServer(login, "mysql");
  try {
    const o = { tools, manifestFile: path.resolve(need("file")), database: need("database"), into: need("into"), key, create: createDatabaseOn(admin) };
    if (command === "restore") await restoreDatabase(o);
    else {
      const until = new Date(need("until"));
      if (!/(Z|[+-]\d\d:?\d\d)$/.test(need("until")) || Number.isNaN(until.getTime())) throw new Error("--until needs a time with a zone, e.g. 2026-12-05T10:15:00Z");
      await restoreToPointInTime({ ...o, until, binaryLogs: binaryLogsOf(admin) });
    }
    console.log(`mysql-backup: ${command} of ${o.database} into ${o.into} done. Check it before pointing anything at it.`);
    return 0;
  } finally { await admin.close(); }
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error("mysql-backup: FAILED:", (e as Error).message); process.exitCode = e instanceof ToolMissing ? 3 : 1; });
