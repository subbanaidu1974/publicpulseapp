/**
 * Backup and restore drill of the MySQL audit store (S-253). Synthetic entries in throw-away databases; see server/data/auditDrill.ts.
 *   MYSQL_BACKUP_URL=mysql://user:password@host:port [MYSQL_BACKUP_CONTAINER=pp-mysql] npx tsx scripts/audit-restore-drill.ts [--entries 2000] [--prefix pp_] [--json out.json]
 * The user needs CREATE and DROP on `<prefix>auddrill_*` databases. Exit 0 passed, 1 failed. Never prints a password or key.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBackupKey } from "../server/civic/backup";
import { DevKeyProvider } from "../server/civic/core";
import { runAuditDrill } from "../server/data/auditDrill";
import { mysqlTools, parseLogin } from "../server/shared/mysqlBackup";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main(): Promise<number> {
  const url = process.env.MYSQL_BACKUP_URL;
  if (!url) throw new Error("MYSQL_BACKUP_URL is required (mysql://user:password@host:port)");
  const login = parseLogin(url);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-audit-drill-"));
  try {
    const r = await runAuditDrill({ login, tools: mysqlTools(login, process.env.MYSQL_BACKUP_CONTAINER || undefined), dir, key: resolveBackupKey(), keys: new DevKeyProvider("drill-key-not-a-secret"), prefix: arg("prefix") ?? "pp_", entries: Number(arg("entries")) || undefined });
    const out = { ...r, machine: `${os.platform()} ${os.release()}, ${os.cpus()[0].model.trim()} x ${os.cpus().length}`, node: process.version, label: "test box, not production hardware" };
    console.log(JSON.stringify(out, null, 2));
    if (arg("json")) fs.writeFileSync(arg("json")!, JSON.stringify(out, null, 2) + "\n");
    return r.ok ? 0 : 1;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().then((c) => { process.exitCode = c; }, (e) => { console.error("audit-restore-drill: FAILED:", (e as Error).message); process.exitCode = 1; });
