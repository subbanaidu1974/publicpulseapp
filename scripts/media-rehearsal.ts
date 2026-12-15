/**
 * A timed SYNTHETIC rehearsal of the move to the object store (S-259). Invented files only; nothing real is read, nothing outside this machine is
 * touched. The content database is a throw-away file and the store is a throw-away folder, or the S3-compatible store named by MEDIA_S3_* with --s3
 * (a local MinIO: the bucket must already exist and must hold nothing you want; the run removes only its own objects).
 *
 *   npx tsx scripts/media-rehearsal.ts --count 5000 --out <folder>/SYNTHETIC-media-migration-rehearsal.md
 *   npx tsx scripts/media-rehearsal.ts --count 5000 --s3 --out ...
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteDb } from "../server/data";
import { setContentDb, migrateContent } from "../server/media/db";
import { LocalObjectStore } from "../server/media/objectStore";
import { formatRehearsal, runRehearsal } from "../server/media/rehearsal";
import { MediaRepo } from "../server/media/repo";
import { S3ObjectStore, s3ConfigFromEnv } from "../server/media/s3Store";

const args = process.argv.slice(2);
const value = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

async function main(): Promise<number> {
  const count = Number(value("--count") ?? 2000), out = value("--out");
  if (!Number.isInteger(count) || count < 1 || count > 100_000) { console.error("--count must be a whole number from 1 to 100000"); return 2; }
  if (out && !/SYNTHETIC/.test(path.basename(out))) { console.error("refused: the report's file name must contain SYNTHETIC"); return 2; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rehearsal-"));
  try {
    const db = SqliteDb.open(path.join(dir, "content.db"));
    await migrateContent(db);
    setContentDb(db);
    let store: LocalObjectStore | S3ObjectStore, label: string;
    if (args.includes("--s3")) {
      const { config, problems } = s3ConfigFromEnv();
      if (!config) { console.error("refused: " + problems.join("; ")); return 2; }
      if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(config.endpoint)) { console.error("refused: a rehearsal only runs against a store on this machine"); return 2; }
      store = new S3ObjectStore(config); label = `a local S3-compatible store (${config.endpoint}, bucket ${config.bucket})`;
    } else { store = new LocalObjectStore(path.join(dir, "store"), "rehearsal"); label = "a local folder store"; }
    const result = await runRehearsal(store, new MediaRepo(db), { count });
    const text = formatRehearsal(result, { store: label, when: new Date() });
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, text); console.log("wrote " + out); } else console.log(text);
    return result.checksumMismatches === 0 && result.rows === count && result.objects === count ? 0 : 1;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().then((c) => { process.exitCode = c; }).catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
