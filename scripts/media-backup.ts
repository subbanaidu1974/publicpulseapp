/**
 * Encrypted backup of the media content store: database and objects (S-258, S-262; docs/backend/MEDIA_STORAGE.md section 19).
 *
 *   tsx scripts/media-backup.ts backup  [--dir data/backups/media] [--keep 14] [--objects-only]
 *   tsx scripts/media-backup.ts verify  [--file <media-stamp>.manifest.json]     newest set when --file is left out
 *   tsx scripts/media-backup.ts drill   [--file <manifest>]                      restore into a temporary folder and check counts, files, checksums
 *   tsx scripts/media-backup.ts restore --file <manifest> --into <empty folder>  writes content.db and store/<key>
 *
 * Env: MEDIA_DB / MEDIA_DB_URL and MEDIA_STORE_DIR (as the server), CIVIC_BACKUP_KEY (required in production), MEDIA_BACKUP_DIR.
 * With a MySQL content database (MEDIA_DB_URL) the database is dumped through the S-273 tooling when MYSQL_BACKUP_URL (and, to run the MySQL tools
 * with docker exec, MYSQL_BACKUP_CONTAINER) is set; otherwise the set holds the objects only and says so (--objects-only makes that explicit).
 * Exit codes: 0 done; 1 failed or the set does not verify; 2 bad arguments. Never prints a key.
 */
import "dotenv/config";
import path from "node:path";
import { resolveBackupKey } from "../server/civic/backup";
import { contentDb } from "../server/media/db";
import { contentDrill, createContentBackup, latestContentBackup, restoreContentBackup, verifyContentBackup } from "../server/media/backup";
import { objectStore } from "../server/media/service";
import { mysqlTools, parseLogin } from "../server/shared/mysqlBackup";

const args = process.argv.slice(2);
const command = args[0];
const flag = (n: string): boolean => args.includes(n);
const value = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

async function manifestArg(dir: string): Promise<string> {
  const f = value("--file") ?? (await latestContentBackup(dir));
  if (!f) throw new Error("no media backup found in " + dir + " (use --file)");
  return path.resolve(f);
}

async function main(): Promise<number> {
  if (!["backup", "verify", "drill", "restore"].includes(command ?? "")) { console.error("usage: media-backup.ts backup|verify|drill|restore (see the header of this file)"); return 2; }
  const key = resolveBackupKey();
  if (!process.env.CIVIC_BACKUP_KEY) console.warn("media-backup: CIVIC_BACKUP_KEY not set; using the public DEV key (non-production only, no confidentiality)");
  const dir = path.resolve(value("--dir") || process.env.MEDIA_BACKUP_DIR || "data/backups/media");

  if (command === "backup") {
    const db = await contentDb();
    let mysql: { tools: ReturnType<typeof mysqlTools>; database: string } | undefined;
    if (db.engine === "mysql" && !flag("--objects-only") && process.env.MYSQL_BACKUP_URL) {
      mysql = { tools: mysqlTools(parseLogin(process.env.MYSQL_BACKUP_URL), process.env.MYSQL_BACKUP_CONTAINER || undefined), database: new URL(process.env.MEDIA_DB_URL!).pathname.replace(/^\//, "") || "pp_content" };
    }
    const r = await createContentBackup({ dir, key, db, store: objectStore(), keep: Number(value("--keep")) || 14, mysql });
    const d = r.manifest.database;
    console.log(`media-backup: database ${d.engine === "sqlite" ? `${d.file} (${d.bytes} bytes, ${Object.values(d.tables).reduce((a, b) => a + b, 0)} rows)` : d.note}`);
    console.log(`media-backup: ${r.manifest.objects.length} object(s): ${r.written} written, ${r.reused} already in the pool, ${r.manifest.skipped.length} skipped`);
    console.log(`media-backup: manifest ${path.basename(r.manifestFile)} rotated=${r.rotated.length}`);
    return 0;
  }
  const file = await manifestArg(dir);
  if (command === "verify") {
    const problems = await verifyContentBackup(file, key);
    for (const p of problems) console.error("media-backup: " + p);
    console.log(problems.length ? `media-backup: ${path.basename(file)} has ${problems.length} problem(s)` : `media-backup: ${path.basename(file)} OK`);
    return problems.length ? 1 : 0;
  }
  if (command === "drill") {
    const r = await contentDrill({ manifestFile: file, key });
    console.log(JSON.stringify({ ...r, tables: undefined, tableCount: Object.keys(r.tables).length }, null, 2));
    return r.ok ? 0 : 1;
  }
  const into = value("--into");
  if (!into) { console.error("--into <empty folder> is required"); return 2; }
  const r = await restoreContentBackup({ manifestFile: file, key, destDir: into });
  console.log(`media-backup: restored ${r.manifest.objects.length} object(s)${r.dbFile ? " and the database" : ""} into ${path.resolve(into)}. Check it, then point MEDIA_DB and MEDIA_STORE_DIR at it; replay erasures made since (runbook).`);
  return 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error("media-backup: FAILED:", (e as Error).message); process.exitCode = 1; });
