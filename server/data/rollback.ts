import fs from "node:fs";
import { copyTables, verifyTables } from "./copy";
import { addLazyColumns, schemaGaps, type CutoverStore } from "./cutover";
import { checksumOf, migrationGaps } from "./migrate";
import { AuditStore, type AuditKeys } from "./repos/audit";
import { SqliteDb } from "./sqliteAdapter";
import { ident, type Db } from "./types";

/**
 * The way back from MySQL to SQLite for a switched store (S-256, `npm run cutover -- back`). The SQLite file frozen at the switch misses every
 * write since, so a NEW file is built: the frozen file's schema brought to this release, emptied, filled from MySQL, and compared row by row.
 * MySQL is only read. Deletions made since the switch (erasure above all) therefore stay deleted. The frozen file is renamed, never removed.
 * Anything that does not fit refuses; nothing is installed until every store asked for has been built and compared.
 */
export class RollbackRefused extends Error {
  constructor(public store: CutoverStore, reason: string) { super(`rollback of the ${store} store is refused: ${reason}`); this.name = "RollbackRefused"; }
}

export interface BackPlan {
  store: CutoverStore;
  /** The frozen SQLite file. */
  file: string;
  /** The live MySQL database. */
  source: Db;
  /** What its `migrations` table must hold for this release. */
  expected: { id: string; checksum: string }[];
  /** The SQLite migrations of this release for the store, in order. */
  sqlite: { id: string; sql: string }[];
  /** Needed for the audit log: the chain is verified before it is copied. */
  keys?: AuditKeys;
}

const AUTOINCREMENT = /\bAUTOINCREMENT\b/i;

/** The log in MySQL verifies, and it continues the frozen SQLite log: its last entry is there with the same hash. */
async function checkAuditChain(p: BackPlan, frozen: Db): Promise<void> {
  if (!p.keys) throw new RollbackRefused(p.store, "no key to verify the audit chain with");
  const log = new AuditStore(p.source, p.keys);
  const check = await log.verify();
  if (!check.ok) throw new RollbackRefused(p.store, `the audit chain in MySQL does not verify (${check.reason}); find out why before anything is moved`);
  const last = await frozen.get<{ seq: number; hash: string }>("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1");
  if (last && (await log.hashAt(Number(last.seq))) !== last.hash) throw new RollbackRefused(p.store, `entry ${last.seq} of the SQLite log is not in MySQL: the two logs have forked (something wrote to the SQLite file after the switch)`);
}

/** Builds and verifies the new SQLite file beside the frozen one. Changes neither the frozen file nor MySQL. */
export async function buildSqliteCopy(p: BackPlan, stamp: string): Promise<{ temp: string; tables: number; rows: number }> {
  const refuse = (why: string) => new RollbackRefused(p.store, why);
  if (!fs.existsSync(p.file)) throw refuse(`${p.file} is not there; its schema is needed (restore it from the backup taken before the switch)`);
  let state;
  try { state = await migrationGaps(p.source, p.expected); } catch (e) { throw refuse(`the MySQL database cannot be read (${String((e as Error).message).slice(0, 120)})`); }
  if (state.pending.length) throw refuse(`the MySQL database is behind this release (not applied: ${state.pending.join(", ")}); run db:migrate first`);
  if (state.drift.length || state.unknown.length) throw refuse(`the MySQL database has migrations this release does not know or has in another form (${[...state.drift, ...state.unknown].join(", ")}); use the release that applied them`);

  const temp = `${p.file}.rollback-new-${stamp}`;
  let target: SqliteDb | null = null;
  try {
    const frozen = SqliteDb.open(p.file, { readOnly: true });
    try {
      if (p.store === "audit") await checkAuditChain(p, frozen);
      await frozen.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    } finally { await frozen.close(); }
    fs.chmodSync(temp, 0o600);
    target = SqliteDb.open(temp);
    await target.exec("PRAGMA foreign_keys = OFF");

    const applied = new Set((await target.all<{ id: string }>("SELECT id FROM migrations")).map((r) => r.id));
    for (const m of p.sqlite.filter((x) => !applied.has(x.id))) {
      await target.exec(m.sql);
      await target.run("INSERT INTO migrations (id, applied_at, checksum) VALUES (?, ?, ?)", [m.id, new Date().toISOString(), checksumOf(m.sql)]);
    }
    await addLazyColumns(p.store, target);

    const gaps = await schemaGaps(target, p.source);
    if (gaps.length) throw refuse(`MySQL and this release's SQLite schema differ: ${gaps.slice(0, 5).join("; ")}`);
    const objects = await target.all<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
    const tables = objects.filter((o) => o.type === "table" && o.name !== "migrations").map((o) => o.name);
    const here = new Set([...tables, "migrations", ...(p.store === "audit" ? ["audit_head"] : [])]);
    const theirs = await p.source.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'");
    for (const { n } of theirs.filter((t) => !here.has(t.n))) {
      if (Number((await p.source.get<{ c: number }>(`SELECT COUNT(*) AS c FROM \`${ident(n)}\``))!.c) > 0) throw refuse(`table ${n} has rows in MySQL and no table in SQLite; they would be lost`);
    }

    // the append-only and frozen-wording triggers would refuse the emptying and the load: taken off this new file and put back exactly
    const triggers = objects.filter((o) => o.type === "trigger");
    for (const t of triggers) await target.exec(`DROP TRIGGER "${ident(t.name)}"`);
    for (const t of tables) await target.exec(`DELETE FROM "${ident(t)}"`);
    const rows = (await copyTables(p.source, target, tables)).rows;
    for (const t of triggers) await target.exec(t.sql!);
    if ((await target.all("PRAGMA foreign_key_check")).length) throw refuse("the copied rows break a foreign key of the SQLite schema");

    // ids that are never reused (AUTOINCREMENT): continue after the highest MySQL handed out, not only after the highest row still there
    for (const t of objects.filter((o) => o.type === "table" && AUTOINCREMENT.test(o.sql ?? ""))) {
      const ddl = await p.source.get<Record<string, string>>(`SHOW CREATE TABLE \`${ident(t.name)}\``);
      const next = Number(/\bAUTO_INCREMENT=(\d+)/.exec(ddl?.["Create Table"] ?? "")?.[1] ?? 1);
      const have = await target.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = ?", [t.name]);
      if (have) await target.run("UPDATE sqlite_sequence SET seq = ? WHERE name = ?", [Math.max(Number(have.seq), next - 1), t.name]);
      else if (next > 1) await target.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", [t.name, next - 1]);
    }

    const verify = await verifyTables(p.source, target, tables); // also catches a write to MySQL during the copy
    const differing = verify.tables.filter((t) => !t.same).map((t) => t.table);
    if (differing.length) throw refuse(`the new file differs from MySQL (${differing.join(", ")}); is something still writing to it?`);
    await target.close(); target = null;
    return { temp, tables: tables.length, rows };
  } catch (e) {
    await target?.close();
    fs.rmSync(temp, { force: true });
    throw e instanceof RollbackRefused ? e : refuse(String((e as Error).message));
  }
}

/** Puts the built file in place of the frozen one, which is renamed (with its WAL files) and kept. The application must be stopped. */
export function installSqliteCopy(file: string, temp: string, stamp: string): string {
  const aside = `${file}.before-rollback-${stamp}`;
  const moved: string[] = [];
  try {
    for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(file + suffix)) { fs.renameSync(file + suffix, aside + suffix); moved.push(suffix); }
    fs.renameSync(temp, file);
  } catch (e) {
    for (const suffix of moved) fs.renameSync(aside + suffix, file + suffix);
    throw e;
  }
  return aside;
}
