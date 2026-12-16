/**
 * The files of a civic backup set (S-273): issue photos and voice notes, consultation recordings and submitted photos. The four store files
 * only NAME these files; without them a restore gives rows that point at nothing.
 *
 * Opt-in (scripts/backup.ts --with-files). Each file is encrypted once into `<dir>/files-pool/` (named from its place and content, so the next
 * set reuses it) and listed in the manifest of the set. The manifest holds paths and checksums, never a key. Issue media is already encrypted at
 * rest; it is encrypted again, so a copy of the backup folder reads nothing without the backup key.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const FILES_POOL = "files-pool";
export const FILE_ROOTS = ["civic-media", "consultation-audio", "photo-submissions"] as const;
export type FileRoot = (typeof FILE_ROOTS)[number];
export interface BackedUpFile { root: FileRoot; path: string; pool: string; plainBytes: number; sha256: string; encBytes: number; encSha256: string }
export interface FileSet { entries: BackedUpFile[] }

type Crypt = (b: Buffer) => Buffer;
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** The folders the server writes these files to. The same defaults as issues/media.ts, consultations/staff.ts and photo-submissions.ts. */
export function fileDirs(env: NodeJS.ProcessEnv = process.env): Record<FileRoot, string> {
  const media = env.CIVIC_MEDIA_DIR || path.join("data", "civic-media");
  return {
    "civic-media": path.resolve(media),
    "consultation-audio": path.resolve(env.CONSULT_AUDIO_DIR || path.join(media, "consultation-audio")),
    "photo-submissions": path.resolve(env.PHOTO_SUBMISSIONS_DIR || path.join("data", "photo-submissions")),
  };
}

/** Relative paths (with "/") of the regular files under `dir`, leaving out the folder `skip`. A missing folder holds nothing. */
function walk(dir: string, skip: string[], rel = ""): string[] {
  let names: fs.Dirent[];
  try { names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return names.flatMap((d) => {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) return skip.includes(path.join(dir, r)) ? [] : walk(dir, skip, r);
    return d.isFile() ? [r] : [];
  });
}

/** Encrypts every file into the pool of `backupDir`. A file that goes away between listing and reading (an erasure) is left out. */
export function backupFiles(backupDir: string, encrypt: Crypt, decrypt: Crypt, dirs = fileDirs()): FileSet {
  const pool = path.join(backupDir, FILES_POOL);
  fs.mkdirSync(pool, { recursive: true });
  const entries: BackedUpFile[] = [];
  for (const root of FILE_ROOTS) {
    const nested = FILE_ROOTS.filter((r) => r !== root).map((r) => dirs[r]);
    for (const rel of walk(dirs[root], nested).sort()) {
      let plain: Buffer;
      try { plain = fs.readFileSync(path.join(dirs[root], rel)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
      const plainSha = sha(plain), name = `${sha(Buffer.from(`${root}/${rel}\n${plainSha}`))}.enc`, file = path.join(pool, name);
      let enc: Buffer | null = null;
      if (fs.existsSync(file)) {
        const held = fs.readFileSync(file);
        try { if (sha(decrypt(held)) === plainSha) enc = held; } catch { /* damaged, or written with an older key: write it again */ }
      }
      if (!enc) {
        enc = encrypt(plain);
        fs.writeFileSync(`${file}.partial`, enc, { mode: 0o600 });
        fs.renameSync(`${file}.partial`, file);
      }
      entries.push({ root, path: rel, pool: name, plainBytes: plain.length, sha256: plainSha, encBytes: enc.length, encSha256: sha(enc) });
    }
  }
  return { entries };
}

/** One entry's content, checked against the manifest. Throws with the reason. */
export function openFile(backupDir: string, e: BackedUpFile, decrypt: Crypt): Buffer {
  if (!/^[0-9a-f]{64}\.enc$/.test(e.pool)) throw new Error("unsafe file name in the manifest");
  const blob = fs.readFileSync(path.join(backupDir, FILES_POOL, e.pool));
  if (sha(blob) !== e.encSha256) throw new Error("does not match its checksum");
  const plain = decrypt(blob);
  if (plain.length !== e.plainBytes || sha(plain) !== e.sha256) throw new Error("content differs from the manifest");
  return plain;
}

/** Where an entry belongs on disk. Refuses a path that would leave its folder. */
export function targetPath(e: BackedUpFile, dirs: Record<FileRoot, string>): string {
  const dir = dirs[e.root];
  const out = dir ? path.resolve(dir, e.path) : "";
  if (!dir || !out.startsWith(dir + path.sep)) throw new Error("unsafe file path in the manifest");
  return out;
}

/** A row of a restored store that names a file. */
export interface FileRef { table: string; root: FileRoot; path: string; sha256: string | null }

/** The restore check for files: every file of the set reads back, and every row that names a file has it. Returns the problems. */
export function checkFiles(backupDir: string, set: FileSet, refs: FileRef[], decrypt: Crypt): string[] {
  const problems: string[] = [];
  const held = new Map<string, BackedUpFile>();
  for (const e of set.entries) {
    try { openFile(backupDir, e, decrypt); held.set(`${e.root}/${e.path}`, e); }
    catch (x) { problems.push(`file ${e.root}/${e.path}: ${(x as Error).message}`); }
  }
  for (const r of refs) {
    const e = held.get(`${r.root}/${r.path}`);
    if (!e) problems.push(`${r.table}: the file ${r.root}/${r.path} is not in the backup`);
    else if (r.sha256 && e.sha256 !== r.sha256) problems.push(`${r.table}: the file ${r.root}/${r.path} differs from the checksum in the database`);
  }
  return problems;
}

/** Removes pool files that no remaining manifest names. Deletes nothing when a manifest cannot be read. */
export function prunePool(backupDir: string): string[] {
  const pool = path.join(backupDir, FILES_POOL);
  if (!fs.existsSync(pool)) return [];
  const named = new Set<string>();
  for (const f of fs.readdirSync(backupDir)) {
    if (!/^civic-\d{8}T\d{6}Z\.manifest\.json$/.test(f)) continue;
    try { for (const e of (JSON.parse(fs.readFileSync(path.join(backupDir, f), "utf8")) as { files?: FileSet }).files?.entries ?? []) named.add(e.pool); }
    catch { return []; }
  }
  const gone: string[] = [];
  for (const f of fs.readdirSync(pool)) {
    if (!named.has(f)) { fs.rmSync(path.join(pool, f), { force: true }); gone.push(f); }
  }
  return gone;
}
