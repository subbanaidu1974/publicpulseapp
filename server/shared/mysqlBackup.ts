/**
 * Logical backup and point-in-time restore of MySQL databases (S-273), using the server's own tools, either on PATH or inside a container
 * (`docker exec`). Command line: scripts/mysql-backup.ts; procedure: docs/RUNBOOK.md.
 *
 * A backup is a SET: one encrypted dump per database plus a manifest. Each dump is one consistent snapshot of its database
 * (`mysqldump --single-transaction`) and records the binary log position of that snapshot, so changes made after it can be replayed up to a
 * chosen moment with `mysqlbinlog`. The files use the format of the SQLite backups (server/civic/backup.ts): "PPBK1" | iv | AES-256-GCM
 * ciphertext | tag. Dumps are encrypted as they stream: plaintext never touches the disk. The password goes to the tools through MYSQL_PWD,
 * never on a command line.
 *
 * A restore never overwrites: the target database must not exist. A dump is authenticated completely BEFORE its first byte reaches the server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type Tool = "mysqldump" | "mysql" | "mysqlbinlog";
export interface Tools {
  has(tool: Tool): Promise<boolean>;
  spawn(tool: Tool, args: string[]): ChildProcess;
  /** where the tools run, for messages */
  where: string;
}

export interface ServerLogin { host: string; port: number; user: string; password: string }

export function parseLogin(url: string): ServerLogin {
  const u = new URL(url);
  if (u.protocol !== "mysql:") throw new Error("the server address must be mysql://user:password@host:port");
  return { host: u.hostname, port: u.port ? Number(u.port) : 3306, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

const NAME = /^[A-Za-z0-9_]{1,64}$/;
export function databaseName(name: string): string {
  if (!NAME.test(name)) throw new Error(`unsafe database name "${name}"`);
  return name;
}

/**
 * The real tools. With `container`, they run inside it and reach the server over its local socket (`login.host`/`port` are then only how THIS
 * process reaches it); otherwise they are looked up on PATH and connect to `login.host`.
 */
export function mysqlTools(login: ServerLogin, container?: string): Tools {
  if (container && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) throw new Error(`unsafe container name "${container}"`);
  const env = { ...process.env, MYSQL_PWD: login.password, TZ: "UTC" };
  const connect = container ? [`--user=${login.user}`] : [`--host=${login.host}`, `--port=${login.port}`, "--protocol=TCP", `--user=${login.user}`];
  const inContainer = ["exec", "-i", "-e", "MYSQL_PWD", "-e", "TZ", container ?? ""];
  const start = (tool: Tool, args: string[]) => (container ? spawn("docker", [...inContainer, tool, ...args], { env }) : spawn(tool, args, { env }));
  return {
    where: container ? `container ${container}` : "PATH",
    spawn: (tool, args) => start(tool, [...connect, ...args]),
    has: (tool) => new Promise((resolve) => {
      const p = start(tool, ["--version"]);
      p.on("error", () => resolve(false));
      p.on("close", (code) => resolve(code === 0));
      p.stdout?.resume(); p.stderr?.resume();
    }),
  };
}

/** Resolves when the tool exits 0; otherwise rejects with the end of what it wrote to stderr. */
function finished(p: ChildProcess, what: string): Promise<void> {
  let err = "";
  p.stderr?.on("data", (d) => { err = (err + d).slice(-2000); });
  return new Promise((resolve, reject) => {
    p.on("error", (e) => reject(new Error(`${what} could not start: ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${what} failed (exit ${code}): ${err.replace(/^.*Using a password.*$/gm, "").trim()}`))));
  });
}

/* ---------------- encrypted streams, same layout as server/civic/backup.ts ---------------- */

const MAGIC = Buffer.from("PPBK1");
const IV_LEN = 12, TAG_LEN = 16;

/** Encrypts `source` into a new file; returns the size and sha256 of the file. */
export async function encryptToFile(source: Readable, file: string, key: Buffer): Promise<{ bytes: number; sha256: string }> {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(MAGIC);
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const frame = new Transform({
    construct(cb) { this.push(Buffer.concat([MAGIC, iv])); cb(); },
    transform(chunk, _enc, cb) { cb(null, chunk); },
    flush(cb) { cb(null, cipher.getAuthTag()); },
  });
  const measure = new Transform({ transform(chunk: Buffer, _enc, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); } });
  await pipeline(source, cipher, frame, measure, fs.createWriteStream(file, { flags: "wx", mode: 0o600 }));
  return { bytes, sha256: hash.digest("hex") };
}

/** Decrypts a backup file into `sink`. The tag is checked at the END: use verifyFile first when the sink acts on what it receives. */
export async function decryptFile(file: string, key: Buffer, sink: Writable): Promise<void> {
  const size = fs.statSync(file).size;
  const head = Buffer.alloc(MAGIC.length + IV_LEN), tag = Buffer.alloc(TAG_LEN);
  const fd = fs.openSync(file, "r");
  try {
    if (size < head.length + TAG_LEN) throw new Error("not a People Pulse backup file");
    fs.readSync(fd, head, 0, head.length, 0);
    fs.readSync(fd, tag, 0, TAG_LEN, size - TAG_LEN);
  } finally { fs.closeSync(fd); }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a People Pulse backup file");
  const d = crypto.createDecipheriv("aes-256-gcm", key, head.subarray(MAGIC.length));
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  const body = size - TAG_LEN > head.length ? fs.createReadStream(file, { start: head.length, end: size - TAG_LEN - 1 }) : new PassThrough().end();
  try { await pipeline(body, d, sink); }
  catch (e) {
    if (/authenticate/i.test((e as Error).message)) throw new Error("backup authentication failed (wrong key or file was modified)");
    throw e;
  }
}

const nowhere = () => new Writable({ write(_c, _e, cb) { cb(); } });
export const sha256File = async (file: string): Promise<string> => {
  const h = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), new Writable({ write(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest("hex");
};

/* ---------------- backup set ---------------- */

export interface BinlogPosition { file: string; position: number }
export interface TableCheck { table: string; rows: number; digest: string }
export interface DatabaseBackup {
  name: string; file: string; bytes: number; sha256: string; plainBytes: number;
  /** null when the backup was taken without a position: it cannot be rolled forward */
  binlog: BinlogPosition | null;
  /** recorded only when the caller supplies them for a database nobody was writing to */
  tables?: TableCheck[];
}
export interface MysqlManifest { kind: "mysql-logical"; version: 1; createdAt: string; databases: DatabaseBackup[] }

const POSITION = /CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='([^']+)', SOURCE_LOG_POS=(\d+)/;
const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.(\d+)Z$/, "$1Z");
const SET_RE = /^mysql-(\d{8}T\d{9}Z)\.(?:manifest\.json|[A-Za-z0-9_]+\.sql\.enc)$/;

export function dumpArgs(database: string, binlogPosition: boolean): string[] {
  return ["--single-transaction", "--quick", "--routines", "--triggers", "--events", "--hex-blob", "--no-tablespaces", "--set-gtid-purged=OFF",
    "--default-character-set=utf8mb4", ...(binlogPosition ? ["--source-data=2"] : []), databaseName(database)];
}

export interface BackupOptions {
  tools: Tools; databases: string[]; dir: string; key: Buffer; now?: Date;
  /** keep this many newest sets (default 14) */
  keep?: number;
  /** record the binary log position (default true). Needs binary logging and a short global read lock at the start of each dump. */
  binlogPosition?: boolean;
  checks?: (database: string) => Promise<TableCheck[]>;
}

export async function backupDatabases(o: BackupOptions): Promise<{ manifestFile: string; manifest: MysqlManifest; rotated: string[] }> {
  if (!o.databases.length) throw new Error("no databases to back up");
  o.databases.forEach(databaseName);
  const now = o.now ?? new Date(), stamp = stampOf(now), wantPosition = o.binlogPosition ?? true;
  fs.mkdirSync(o.dir, { recursive: true });
  const written: string[] = [];
  try {
    const databases: DatabaseBackup[] = [];
    for (const name of o.databases) {
      const tables = o.checks ? await o.checks(name) : undefined;
      const file = `mysql-${stamp}.${name}.sql.enc`, full = path.join(o.dir, file);
      const dump = o.tools.spawn("mysqldump", dumpArgs(name, wantPosition));
      const exit = finished(dump, `mysqldump of ${name}`);
      let head = "", tail = "", plainBytes = 0;
      const watch = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          plainBytes += chunk.length;
          if (head.length < 65_536) head += chunk.toString("latin1");
          tail = (tail + chunk.subarray(-200).toString("latin1")).slice(-200);
          cb(null, chunk);
        },
      });
      written.push(full);
      dump.stdout!.once("error", (e) => watch.destroy(e));
      dump.stdout!.pipe(watch);
      const [exited, encrypted] = await Promise.allSettled([exit, encryptToFile(watch, full, o.key)]);
      if (exited.status === "rejected") throw exited.reason as Error;
      if (encrypted.status === "rejected") throw encrypted.reason as Error;
      if (!tail.includes("-- Dump completed")) throw new Error(`mysqldump of ${name} ended early (no completion line)`);
      const m = POSITION.exec(head);
      if (wantPosition && !m) throw new Error(`mysqldump of ${name} recorded no binary log position (is binary logging on?)`);
      databases.push({ name, file, ...encrypted.value, plainBytes, binlog: m ? { file: m[1], position: Number(m[2]) } : null, ...(tables ? { tables } : {}) });
    }
    const manifest: MysqlManifest = { kind: "mysql-logical", version: 1, createdAt: now.toISOString(), databases };
    const manifestFile = path.join(o.dir, `mysql-${stamp}.manifest.json`);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return { manifestFile, manifest, rotated: rotateSets(o.dir, o.keep ?? 14) };
  } catch (e) {
    for (const f of written) fs.rmSync(f, { force: true });
    throw e;
  }
}

/** Keeps the newest `keep` complete sets (those with a manifest); removes older ones. Other files are left alone. */
export function rotateSets(dir: string, keep: number): string[] {
  const files = fs.readdirSync(dir).filter((f) => SET_RE.test(f));
  const stamps = [...new Set(files.filter((f) => f.endsWith(".manifest.json")).map((f) => SET_RE.exec(f)![1]))].sort();
  const drop = new Set(stamps.slice(0, Math.max(0, stamps.length - Math.max(1, keep))));
  const gone = files.filter((f) => drop.has(SET_RE.exec(f)![1]));
  for (const f of gone) fs.rmSync(path.join(dir, f), { force: true });
  return gone;
}

export function readSet(manifestFile: string): MysqlManifest {
  const j = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as MysqlManifest;
  if (j.kind !== "mysql-logical" || j.version !== 1 || !Array.isArray(j.databases)) throw new Error("not a MySQL backup manifest");
  return j;
}

function entryOf(manifest: MysqlManifest, database: string): DatabaseBackup {
  const e = manifest.databases.find((d) => d.name === database);
  if (!e) throw new Error(`database ${database} is not in this backup (it has: ${manifest.databases.map((d) => d.name).join(", ")})`);
  if (path.basename(e.file) !== e.file) throw new Error("backup manifest names a file outside its directory");
  return e;
}

/** Checks the file against the manifest and authenticates every byte, sending nothing anywhere. */
export async function verifyFile(manifestFile: string, database: string, key: Buffer): Promise<DatabaseBackup> {
  const e = entryOf(readSet(manifestFile), database);
  const file = path.join(path.dirname(manifestFile), e.file);
  if ((await sha256File(file)) !== e.sha256) throw new Error("backup file does not match its manifest sha256 (tampered or truncated)");
  await decryptFile(file, key, nowhere());
  return e;
}

/** Creates an empty database; fails when it already exists. */
export type CreateDatabase = (name: string) => Promise<void>;

/** Restores one database of a set into a NEW database `into`. */
export async function restoreDatabase(o: { tools: Tools; manifestFile: string; database: string; into: string; key: Buffer; create: CreateDatabase }): Promise<DatabaseBackup> {
  databaseName(o.into);
  const e = await verifyFile(o.manifestFile, databaseName(o.database), o.key);
  await o.create(o.into);
  const client = o.tools.spawn("mysql", ["--default-character-set=utf8mb4", "--binary-mode", o.into]);
  client.stdout?.resume();
  const exit = finished(client, `restore into ${o.into}`);
  const fed = decryptFile(path.join(path.dirname(o.manifestFile), e.file), o.key, client.stdin!);
  const [a, b] = await Promise.allSettled([exit, fed]);
  if (a.status === "rejected") throw a.reason as Error; // the client's own message explains a broken pipe
  if (b.status === "rejected") throw b.reason as Error;
  return e;
}

/* ---------------- point in time ---------------- */

export class ToolMissing extends Error {
  constructor(tool: Tool, where: string) { super(`${tool} is not available (${where}); a point-in-time restore cannot run here`); this.name = "ToolMissing"; }
}

/** mysqlbinlog's own time format, in UTC (the tool is run with TZ=UTC). It stops BEFORE the first event at or after this second. */
const binlogTime = (t: Date) => t.toISOString().slice(0, 19).replace("T", " ");

export function binlogArgs(o: { from: BinlogPosition; logs: string[]; database: string; into: string; until: Date }): string[] {
  const first = o.logs.indexOf(o.from.file);
  if (first < 0) throw new Error(`the server no longer has binary log ${o.from.file}: changes since this backup cannot be replayed`);
  const files = o.logs.slice(first);
  for (const f of files) if (!/^[A-Za-z0-9_.-]+$/.test(f)) throw new Error(`unsafe binary log name "${f}"`);
  // --database filters on the name AFTER --rewrite-db
  return ["--read-from-remote-server", `--start-position=${o.from.position}`, `--stop-datetime=${binlogTime(o.until)}`,
    `--rewrite-db=${databaseName(o.database)}->${databaseName(o.into)}`, `--database=${o.into}`, "--skip-gtids", ...files];
}

export interface PitrOptions {
  tools: Tools; manifestFile: string; database: string; into: string; key: Buffer; create: CreateDatabase; until: Date;
  /** the server's binary log files, oldest first (SHOW BINARY LOGS) */
  binaryLogs: () => Promise<string[]>;
}

/** Restores the backup into a new database, then replays that database's changes from the binary log up to `until`. */
export async function restoreToPointInTime(o: PitrOptions): Promise<void> {
  if (!(await o.tools.has("mysqlbinlog"))) throw new ToolMissing("mysqlbinlog", o.tools.where); // before anything is created
  const manifest = readSet(o.manifestFile);
  const e = entryOf(manifest, o.database);
  if (!e.binlog) throw new Error("this backup recorded no binary log position: it cannot be rolled forward");
  if (o.until.getTime() < Date.parse(manifest.createdAt)) throw new Error("the requested moment is before this backup was taken: use an older backup");
  const args = binlogArgs({ from: e.binlog, logs: await o.binaryLogs(), database: o.database, into: o.into, until: o.until });
  await restoreDatabase(o);
  const reader = o.tools.spawn("mysqlbinlog", args);
  const client = o.tools.spawn("mysql", ["--default-character-set=utf8mb4", "--binary-mode"]);
  client.stdout?.resume();
  const done = [finished(reader, "mysqlbinlog"), finished(client, `replay into ${o.into}`), pipeline(reader.stdout!, client.stdin!)];
  const results = await Promise.allSettled(done);
  for (const r of results) if (r.status === "rejected") throw new Error(`${(r.reason as Error).message}. Database ${o.into} is incomplete: drop it and start again`);
}
