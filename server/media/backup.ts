/**
 * Encrypted backup of the CONTENT store: the media database and the object store (S-258, S-262 wave 2; docs/backend/MEDIA_STORAGE.md section 19).
 * It reuses the civic backup's file format and key (`encryptBuffer`, `decryptBuffer`, `resolveBackupKey`: "PPBK1", AES-256-GCM, CIVIC_BACKUP_KEY),
 * and for a MySQL content database it calls dev2's `backupDatabases` (server/shared/mysqlBackup.ts) instead of writing a second dump tool.
 *
 *   media-<stamp>.manifest.json    what the set holds (database entry, one entry per object with plain and encrypted checksums)
 *   media-<stamp>.db.enc           SQLite content database, a consistent snapshot (VACUUM INTO), encrypted
 *   media-objects/<name>.enc       one encrypted file per object. <name> = sha256(key + plain checksum), so an object that has not changed is
 *                                  written once and shared by every later set (the pool); a set is only its manifest plus the files it names.
 *
 * Order: the database snapshot first, then the objects. An object uploaded in between is simply not in the set (its row is not either); a file
 * deleted in between is reported as `skipped`. Quarantine (uploads still waiting) is not backed up: a waiting upload is not yet anything.
 * Rotation keeps the newest N manifests, deletes the older ones and then every pool file that no remaining manifest names.
 *
 * What a backup does NOT do: it does not forget erased people. A file removed by account erasure stays in older sets until they rotate out
 * (14 by default), exactly as the civic backup keeps an erased person's rows. A restore must therefore be followed by the erasure replay the runbook
 * describes. Keeping every set only for as long as the owner's retention rule allows is the owner's and counsel's decision (not made here).
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decryptBuffer, encryptBuffer } from "../civic/backup";
import { SqliteDb, type Db } from "../data";
import { backupDatabases, databaseName, type Tools } from "../shared/mysqlBackup";
import { RULES, type Purpose } from "./purposes";
import type { ObjectStore } from "./objectStore";

export const POOL = "media-objects";
const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const MANIFEST_RE = /^media-(\d{8}T\d{6}Z)\.manifest\.json$/;
const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const sqlQuote = (p: string): string => `'${p.replace(/'/g, "''")}'`;

export interface BackedUpObject { key: string; pool: string; plainBytes: number; sha256: string; encBytes: number; encSha256: string }
export type DatabaseEntry =
  | { engine: "sqlite"; file: string; bytes: number; sha256: string; plainBytes: number; tables: Record<string, number> }
  | { engine: "mysql"; name: string; mysqlManifest: string | null; note: string };
export interface ContentManifest {
  kind: "media-content"; version: 1; createdAt: string;
  store: ObjectStore["kind"];
  database: DatabaseEntry;
  objects: BackedUpObject[];
  skipped: { key: string; reason: string }[];
}

export interface BackupOptions {
  dir: string; key: Buffer; db: Db; store: ObjectStore;
  keep?: number; now?: Date;
  /** A MySQL content database is dumped with dev2's tool when this is given; without it the manifest says the database was not included. */
  mysql?: { tools: Tools; database: string };
}

async function tableCounts(db: Db): Promise<Record<string, number>> {
  const names = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);
  const out: Record<string, number> = {};
  for (const n of names) out[n] = Number((await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM "${n.replace(/"/g, '""')}"`))!.c);
  return out;
}

async function exists(p: string): Promise<boolean> { return fs.access(p).then(() => true, () => false); }

async function writeOnce(file: string, data: Buffer): Promise<void> {
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function createContentBackup(o: BackupOptions): Promise<{ manifestFile: string; manifest: ContentManifest; rotated: string[]; reused: number; written: number }> {
  const now = o.now ?? new Date(), stamp = stampOf(now);
  await fs.mkdir(path.join(o.dir, POOL), { recursive: true });
  const manifestFile = path.join(o.dir, `media-${stamp}.manifest.json`);
  if (await exists(manifestFile)) throw new Error("a media backup with this timestamp already exists; wait a second");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-media-bk-"));
  const written: string[] = [];
  try {
    let database: DatabaseEntry;
    if (o.db.engine === "sqlite") {
      const snap = path.join(tmp, "content.db");
      await o.db.exec(`VACUUM INTO ${sqlQuote(snap)}`);
      const plain = await fs.readFile(snap);
      const copy = SqliteDb.open(snap);
      let tables: Record<string, number>;
      try { tables = await tableCounts(copy); } finally { await copy.close(); }
      const blob = encryptBuffer(plain, o.key);
      const file = `media-${stamp}.db.enc`;
      await fs.writeFile(path.join(o.dir, file), blob, { mode: 0o600, flag: "wx" });
      written.push(path.join(o.dir, file));
      database = { engine: "sqlite", file, bytes: blob.length, sha256: sha(blob), plainBytes: plain.length, tables };
    } else if (o.mysql) {
      const name = databaseName(o.mysql.database);
      const r = await backupDatabases({ tools: o.mysql.tools, databases: [name], dir: o.dir, key: o.key, now, keep: o.keep ?? 14 });
      database = { engine: "mysql", name, mysqlManifest: path.basename(r.manifestFile), note: "restore with: npm run backup:mysql -- restore --file <mysqlManifest> --database " + name + " --into <new name>" };
    } else {
      database = { engine: "mysql", name: "", mysqlManifest: null, note: "the MySQL content database is NOT in this set: run npm run backup:mysql -- backup --databases <content database> (needs MYSQL_BACKUP_URL)" };
    }

    const objects: BackedUpObject[] = [];
    const skipped: ContentManifest["skipped"] = [];
    let reused = 0, fresh = 0;
    for (const prefix of ["private", "public"]) {
      for (const head of await o.store.list(prefix)) {
        const data = await o.store.get(head.key);
        if (!data) { skipped.push({ key: head.key, reason: "gone before it was read" }); continue; }
        const plainSha = sha(data), pool = sha(Buffer.from(head.key + "\n" + plainSha)) + ".enc", file = path.join(o.dir, POOL, pool);
        let enc: Buffer;
        if (await exists(file)) { enc = await fs.readFile(file); reused++; }
        else { enc = encryptBuffer(data, o.key); await writeOnce(file, enc); fresh++; }
        objects.push({ key: head.key, pool, plainBytes: data.length, sha256: plainSha, encBytes: enc.length, encSha256: sha(enc) });
      }
    }
    const manifest: ContentManifest = { kind: "media-content", version: 1, createdAt: now.toISOString(), store: o.store.kind, database, objects, skipped };
    await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { manifestFile, manifest, rotated: await rotateContentBackups(o.dir, o.keep ?? 14), reused, written: fresh };
  } catch (e) {
    for (const f of written) await fs.rm(f, { force: true });
    throw e;
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

export async function readContentManifest(file: string): Promise<ContentManifest> {
  const m = JSON.parse(await fs.readFile(file, "utf8")) as ContentManifest;
  if (m.kind !== "media-content" || m.version !== 1) throw new Error("not a media content backup manifest");
  return m;
}

/** Keeps the newest `keep` manifests (and their database files), then removes pool files nothing names. Returns the names removed. */
export async function rotateContentBackups(dir: string, keep: number): Promise<string[]> {
  const stamps = (await fs.readdir(dir)).map((f) => MANIFEST_RE.exec(f)?.[1]).filter((s): s is string => !!s).sort();
  const gone: string[] = [];
  for (const s of stamps.slice(0, Math.max(0, stamps.length - Math.max(1, keep)))) {
    const mf = path.join(dir, `media-${s}.manifest.json`);
    const m = await readContentManifest(mf).catch(() => null);
    if (m?.database.engine === "sqlite") await fs.rm(path.join(dir, m.database.file), { force: true });
    await fs.rm(mf, { force: true });
    gone.push(path.basename(mf));
  }
  const named = new Set<string>();
  for (const f of await fs.readdir(dir)) {
    if (!MANIFEST_RE.test(f)) continue;
    const m = await readContentManifest(path.join(dir, f)).catch(() => null);
    for (const x of m?.objects ?? []) named.add(x.pool);
  }
  for (const f of await fs.readdir(path.join(dir, POOL)).catch(() => [] as string[])) {
    if (f.endsWith(".enc") && !named.has(f)) { await fs.rm(path.join(dir, POOL, f), { force: true }); gone.push(f); }
  }
  return gone;
}

/** The newest manifest in a folder, or null. */
export async function latestContentBackup(dir: string): Promise<string | null> {
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => MANIFEST_RE.test(f)).sort();
  return names.length ? path.join(dir, names[names.length - 1]) : null;
}

/** Checks every file of a set against the manifest (encrypted and plain checksums). Returns the problems; empty means the set is whole and readable with this key. */
export async function verifyContentBackup(manifestFile: string, key: Buffer): Promise<string[]> {
  const m = await readContentManifest(manifestFile), dir = path.dirname(manifestFile), problems: string[] = [];
  if (m.database.engine === "sqlite") {
    try {
      const blob = await fs.readFile(path.join(dir, m.database.file));
      if (sha(blob) !== m.database.sha256) problems.push("database file does not match its checksum");
      else if (decryptBuffer(blob, key).length !== m.database.plainBytes) problems.push("database size differs from the manifest");
    } catch (e) { problems.push("database: " + (e as Error).message); }
  }
  for (const x of m.objects) {
    try {
      const blob = await fs.readFile(path.join(dir, POOL, x.pool));
      if (sha(blob) !== x.encSha256) { problems.push(`${x.key}: file does not match its checksum`); continue; }
      const plain = decryptBuffer(blob, key);
      if (sha(plain) !== x.sha256 || plain.length !== x.plainBytes) problems.push(`${x.key}: content differs from the manifest`);
    } catch (e) { problems.push(`${x.key}: ${(e as Error).message}`); }
  }
  return problems;
}

/** Decrypts a set into `destDir` (must be missing or empty): `content.db` for a SQLite set and `store/<key>` per object. Nothing is written unless the whole set verifies. */
export async function restoreContentBackup(o: { manifestFile: string; key: Buffer; destDir: string }): Promise<{ manifest: ContentManifest; dbFile: string | null; storeDir: string }> {
  const m = await readContentManifest(o.manifestFile), dir = path.dirname(o.manifestFile);
  const dest = path.resolve(o.destDir);
  if ((await exists(dest)) && (await fs.readdir(dest)).length) throw new Error("restore destination is not empty; refusing to overwrite");
  const problems = await verifyContentBackup(o.manifestFile, o.key);
  if (problems.length) throw new Error("the backup does not verify: " + problems.slice(0, 3).join("; "));
  const storeDir = path.join(dest, "store");
  await fs.mkdir(storeDir, { recursive: true });
  let dbFile: string | null = null;
  if (m.database.engine === "sqlite") {
    dbFile = path.join(dest, "content.db");
    await fs.writeFile(dbFile, decryptBuffer(await fs.readFile(path.join(dir, m.database.file)), o.key), { mode: 0o600, flag: "wx" });
  }
  for (const x of m.objects) {
    const target = path.join(storeDir, ...x.key.split("/"));
    if (!path.resolve(target).startsWith(path.resolve(storeDir) + path.sep)) throw new Error("unsafe object key in the manifest");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, decryptBuffer(await fs.readFile(path.join(dir, POOL, x.pool)), o.key), { mode: 0o600, flag: "wx" });
  }
  return { manifest: m, dbFile, storeDir };
}

export interface DrillReport { ok: boolean; problems: string[]; objects: number; readyObjects: number; tables: Record<string, number>; database: "checked" | "not checked (MySQL: use backup:mysql drill)" }

/**
 * Restores the newest set into a temporary folder and proves it is usable: row counts equal the manifest's, every `ready` object (and every variant)
 * has its file, and a file whose stored checksum is known (not application-encrypted) hashes to it. Nothing outside the temporary folder is touched.
 */
export async function contentDrill(o: { manifestFile: string; key: Buffer }): Promise<DrillReport> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-media-drill-"));
  const problems: string[] = [];
  const report: DrillReport = { ok: false, problems, objects: 0, readyObjects: 0, tables: {}, database: "checked" };
  try {
    const r = await restoreContentBackup({ manifestFile: o.manifestFile, key: o.key, destDir: path.join(tmp, "restored") });
    report.objects = r.manifest.objects.length;
    if (!r.dbFile || r.manifest.database.engine !== "sqlite") { report.database = "not checked (MySQL: use backup:mysql drill)"; return { ...report, ok: true }; }
    const db = SqliteDb.open(r.dbFile);
    try {
      report.tables = await tableCounts(db);
      for (const [t, n] of Object.entries(r.manifest.database.tables)) if (report.tables[t] !== n) problems.push(`${t}: manifest ${n} rows, restored ${report.tables[t] ?? "missing"}`);
      const ready = await db.all<{ id: string; purpose: string; object_key: string; stored_sha256: string | null }>("SELECT id, purpose, object_key, stored_sha256 FROM media_object WHERE state = 'ready' AND object_key IS NOT NULL");
      report.readyObjects = ready.length;
      const skipped = new Set(r.manifest.skipped.map((s) => s.key));
      const have = async (key: string): Promise<Buffer | null> => fs.readFile(path.join(r.storeDir, ...key.split("/"))).catch(() => null);
      for (const row of ready) {
        const bytes = await have(row.object_key);
        if (!bytes) { problems.push(`${row.id}: file ${row.object_key} is not in the backup${skipped.has(row.object_key) ? " (it vanished while the backup ran)" : ""}`); continue; }
        const appEncrypted = RULES[row.purpose as Purpose]?.appEncrypt ?? true;
        if (!appEncrypted && row.stored_sha256 && sha(bytes) !== row.stored_sha256) problems.push(`${row.id}: file checksum differs from the database`);
      }
      for (const v of await db.all<{ media_id: string; object_key: string }>("SELECT v.media_id, v.object_key FROM media_variant v JOIN media_object m ON m.id = v.media_id WHERE m.state = 'ready'")) {
        if (!(await have(v.object_key))) problems.push(`${v.media_id}: variant file ${v.object_key} is not in the backup`);
      }
    } finally { await db.close(); }
    report.ok = problems.length === 0;
    return report;
  } catch (e) {
    problems.push((e as Error).message);
    return report;
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}
