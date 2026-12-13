import crypto from "node:crypto";
import { MysqlDb } from "./mysqlAdapter";
import type { Db } from "./types";

/**
 * Migration runner on the data layer (S-249). Same model as the legacy runner in server/civic/core/stores.ts: ordered ids, one `migrations`
 * table per store, a sha256 checksum of each applied migration's SQL, drift detection, idempotent re-runs. Additions:
 *  - a migration is per engine (`sql` is the text for that engine; give `{ sqlite, mysql }` when the DDL differs);
 *  - on MySQL the run holds an advisory lock (GET_LOCK) so only one server migrates at a time;
 *  - MySQL DDL commits implicitly, so a failed migration cannot be rolled back there: a failure stops the run with the migration id, and the
 *    next run finishes it. A statement that fails because its object already exists (or is already gone) is passed over, so an ADD, CREATE or
 *    DROP can run again. A rename cannot.
 * Expand then contract: a migration that adds comes first; code switches; a later migration removes. Never edit an applied migration.
 *  - a migration with `rows` changes rows only (S-256). On MySQL its statements run one by one in a transaction with the record of it, and they
 *    are skipped (only recorded) on a database that had no migration yet: its rows come from the copy, which already has the change. They are
 *    recorded before anything else runs, so a first run that stops partway does not make the next one run them.
 */
export interface Migration { id: string; sql: string | { sqlite?: string; mysql?: string }; rows?: string[] }

export const checksumOf = (sql: string): string => crypto.createHash("sha256").update(sql).digest("hex");

function sqlFor(m: Migration, engine: Db["engine"]): string | null {
  if (typeof m.sql === "string") return m.sql;
  return m.sql[engine] ?? null;
}

/** MySQL errors that say a DDL statement is already done: table, column, key, trigger, foreign key or check exists; table, column, key or trigger is gone. */
const ALREADY_DONE = new Set<unknown>([1050, 1060, 1061, 1359, 1826, 3822, 1051, 1091, 1360]);

/** MySQL text as single statements: a `;` ends one, except inside quotes, comments or a BEGIN ... END body. */
export function mysqlStatements(sql: string): string[] {
  const out: string[] = [];
  const token = /'(?:\\.|''|[^'\\])*'|"(?:\\.|""|[^"\\])*"|`[^`]*`|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|\bEND(?:\s+(?:IF|LOOP|WHILE|REPEAT|CASE))?\b|\b(?:BEGIN|CASE)\b|;/gi;
  let depth = 0, from = 0;
  const cut = (to: number) => { const s = sql.slice(from, to).trim(); if (s.replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, "").trim()) out.push(s); from = to + 1; };
  for (const m of sql.matchAll(token)) {
    const t = m[0].toUpperCase();
    if (t === "BEGIN" || t === "CASE") depth++;
    else if (t === "END" || /^END\s+CASE$/.test(t)) depth--;
    else if (t === ";" && depth <= 0) cut(m.index);
  }
  cut(sql.length);
  return out;
}

/** Runs MySQL DDL; if part of it is already there from an interrupted run, runs what is left statement by statement. */
async function runDdl(db: Db, sql: string): Promise<void> {
  try { await db.exec(sql); return; } catch (e) { if (!ALREADY_DONE.has((e as { code?: unknown }).code)) throw e; }
  for (const s of mysqlStatements(sql)) {
    try { await db.exec(s); } catch (e) { if (!ALREADY_DONE.has((e as { code?: unknown }).code)) throw e; }
  }
}

export interface MigrationStatus { registered: number; applied: number; pending: string[]; drift: string[] }

const TABLE = "CREATE TABLE IF NOT EXISTS migrations (id VARCHAR(190) NOT NULL PRIMARY KEY, applied_at VARCHAR(24) NOT NULL, checksum CHAR(64) NOT NULL)";

export async function migrationStatus(db: Db, list: Migration[]): Promise<MigrationStatus> {
  await db.run(TABLE);
  const rows = await db.all<{ id: string; checksum: string }>("SELECT id, checksum FROM migrations");
  const have = new Map(rows.map((r) => [r.id, r.checksum]));
  const mine = list.filter((m) => sqlFor(m, db.engine) !== null);
  return {
    registered: mine.length, applied: rows.length,
    pending: mine.filter((m) => !have.has(m.id)).map((m) => m.id),
    drift: mine.filter((m) => have.has(m.id) && have.get(m.id) !== checksumOf(sqlFor(m, db.engine)!)).map((m) => m.id),
  };
}

export async function migrate(db: Db, list: Migration[], opts: { allowDrift?: boolean; lockName?: string } = {}): Promise<{ applied: string[] }> {
  let release: (() => Promise<void>) | null = null;
  if (db instanceof MysqlDb) {
    release = await db.lock(opts.lockName ?? "pp_migrate", 60);
    if (!release) throw new Error("another server is running migrations (could not get the migration lock in 60 seconds)");
  }
  try {
    const st = await migrationStatus(db, list);
    if (st.drift.length && !opts.allowDrift) throw new Error(`migration drift: applied migration(s) changed after being applied: ${st.drift.join(", ")} (never edit an applied migration; add a new one)`);
    const applied: string[] = [];
    const creating = st.applied === 0;
    const record = (h: Db, id: string, sql: string) => h.run("INSERT INTO migrations (id, applied_at, checksum) VALUES (?, ?, ?)", [id, new Date().toISOString(), checksumOf(sql)]);
    // A new database gets no row changes. Record that first: after a failure partway the database no longer looks new.
    const skipped = new Set<string>();
    if (creating && db.engine === "mysql") {
      await db.tx(async (tx) => {
        for (const m of list) if (m.rows && st.pending.includes(m.id)) { await record(tx, m.id, sqlFor(m, "mysql")!); skipped.add(m.id); }
      });
    }
    for (const m of list) {
      const sql = sqlFor(m, db.engine);
      if (sql === null || !st.pending.includes(m.id)) continue;
      if (skipped.has(m.id)) { applied.push(m.id); continue; }
      try {
        if (db.engine === "sqlite") {
          await db.tx(async (tx) => { await tx.exec(sql); await record(tx, m.id, sql); });
        } else if (m.rows) {
          await db.tx(async (tx) => { for (const s of m.rows!) await tx.run(s); await record(tx, m.id, sql); });
        } else {
          await runDdl(db, sql);
          await record(db, m.id, sql);
        }
      } catch (e) {
        throw new Error(`migration ${m.id} failed: ${(e as Error).message}`);
      }
      applied.push(m.id);
    }
    return { applied };
  } finally { if (release) await release(); }
}

/** Read-only look at whether a database has the migrations `expected` names, unchanged. Unlike `migrationStatus` it needs no right to create the table. */
export async function migrationGaps(db: Db, expected: { id: string; checksum: string }[]): Promise<{ pending: string[]; drift: string[]; unknown: string[] }> {
  const have = new Map((await db.all<{ id: string; checksum: string }>("SELECT id, checksum FROM migrations")).map((r) => [r.id, r.checksum]));
  const known = new Set(expected.map((m) => m.id));
  return {
    pending: expected.filter((m) => !have.has(m.id)).map((m) => m.id),
    drift: expected.filter((m) => have.has(m.id) && have.get(m.id) !== m.checksum).map((m) => m.id),
    unknown: [...have.keys()].filter((id) => !known.has(id)),
  };
}
