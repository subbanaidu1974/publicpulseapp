/**
 * Restore a backup set of scripts/backup.ts onto a machine that has no data yet (S-273). Usage:
 *   tsx scripts/restore.ts [--file <civic-stamp>.manifest.json] [--dir data/backups]      (container: node dist/scripts/restore.cjs)
 * Puts the four store files at the paths this server reads (CIVIC_DB and friends) and the photos and recordings, when the set holds them, in
 * their folders. It runs the whole restore drill first and refuses where a store file already exists. Stop the app before running it.
 * Needs the SAME CIVIC_BACKUP_KEY that made the set, and the same key provider (CIVIC_DEV_MASTER_KEY here) to read the restored data.
 * Exit 0 restored; 1 refused or failed. Never prints key material.
 */
import "dotenv/config";
import path from "node:path";
import { latestBackup, resolveBackupKey, restoreToLive } from "../server/civic/backup";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dir = path.resolve(arg("dir") || process.env.CIVIC_BACKUP_DIR || "data/backups");
const file = arg("file") ? path.resolve(arg("file")!) : latestBackup(dir);
if (!file) { console.error(`restore: no backup found in ${dir}`); process.exit(1); }
try {
  const r = restoreToLive({ file, key: resolveBackupKey() });
  console.log(`restore: OK ${path.basename(file)}: ${Object.keys(r.stores).length} stores and ${r.files} file(s) restored. Now start the app and check /readyz.`);
  r.notes.forEach((n) => console.log("  note: " + n));
} catch (e) {
  console.error("restore: FAILED:", (e as Error).message);
  process.exit(1);
}
