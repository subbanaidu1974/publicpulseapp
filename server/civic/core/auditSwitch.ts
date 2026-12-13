import fs from "node:fs";
import { AUDIT_GENESIS, MysqlDb, SqliteDb, mysqlConfigFromEnv, type Db, type MysqlConfig, type SecretEnv } from "../../data";
import { checksumOf, migrationGaps } from "../../data/migrate";
import { observeDb } from "../../data/observe";
import { auditMigrations } from "../../data/schema/audit";
import { auditDb } from "./asyncBridge";
import { auditWriterActive, useAuditWriter } from "./index";
import { storeFile } from "./stores";

/**
 * Start-up switch of the audit log from the SQLite store to the data layer (S-253, S-256). Off unless the owner opts in:
 *
 *   PP_AUDIT_STORE unset, empty or "sqlite"   today's behaviour, nothing here runs a statement
 *   PP_AUDIT_STORE=data                       audit entries go to the database named by PP_DB_AUDIT_URL (MySQL), through AuditStore
 *   anything else                             the server refuses to start (a typo must not leave the log on the wrong side)
 *
 * With "data" the server starts only if the targets are ready AND continues the chain the SQLite store ends with. Every refusal names what to do;
 * none of them changes a row. Checks, in order:
 *   1. PP_DB_AUDIT_URL is set (there is deliberately no fallback), the connection works, and the audit tables and head row exist. The
 *      application user cannot create tables, so the migrations are run beforehand by the migrator (see docs/backend/AUDIT_STORE.md).
 *   2. The head row agrees with the log: the row at head.seq has head.hash and no row lies beyond it.
 *   3. The SQLite store's last entry (seq, hash) is in the target at the same seq with the same hash. That is no gap (the target is not
 *      behind) and no fork (the target is not a different history). The target may be AHEAD: that is a restart after the switch, when the
 *      SQLite store is frozen at the cutover head. An empty SQLite log needs nothing.
 *   3a. The target has every audit migration of this release, unchanged (S-256).
 * 4. The redaction user (PP_DB_AUDIT_REDACT_URL, a different user from PP_DB_AUDIT_URL) is set, connects, and may read the head and UPDATE audit rows.
 * Only after all of these does it call useAuditWriter, from which point the synchronous audit() refuses to run.
 *
 * The target is checked cheaply (one row), not re-verified from the start: running `AuditStore.verify()` is the verifier's job (docs).
 */
export type AuditStoreMode = "sqlite" | "data";

export class AuditSwitchRefused extends Error {
  constructor(message: string) { super(`audit store switch refused: ${message}. The server does not start; unset PP_AUDIT_STORE to stay on the SQLite audit store.`); this.name = "AuditSwitchRefused"; }
}

/** The mode asked for by PP_AUDIT_STORE. Throws AuditSwitchRefused for a value that is neither a known mode nor empty. */
export function auditStoreModeFromEnv(env: SecretEnv = process.env): AuditStoreMode {
  const v = (env.PP_AUDIT_STORE ?? "").trim().toLowerCase();
  if (v === "" || v === "sqlite") return "sqlite";
  if (v === "data") return "data";
  throw new AuditSwitchRefused(`PP_AUDIT_STORE must be "data" or "sqlite" (or unset), not "${v.slice(0, 20)}"`);
}

export interface AuditSwitchResult { mode: AuditStoreMode; engine?: "mysql" | "sqlite"; head?: { seq: number; hash: string }; legacyHead?: { seq: number; hash: string } }

interface Head { seq: number; hash: string }

/** Last entry of the SQLite audit store (what the synchronous writer chained from), or the start of a chain when it is empty. */
async function legacyHead(): Promise<Head> {
  const r = await auditDb().get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1"); // runs the store migrations first
  return r ? { seq: Number(r.seq), hash: r.hash } : { seq: 0, hash: AUDIT_GENESIS };
}

/**
 * The same head, read from the file as it is: nothing is migrated or created. A start that is about to be refused must leave every SQLite
 * file's schema unchanged (storeSwitch.ts).
 */
export async function peekAuditHead(): Promise<Head> {
  const empty = { seq: 0, hash: AUDIT_GENESIS };
  const file = storeFile("audit");
  if (file === ":memory:" || !fs.existsSync(file)) return empty;
  const db = SqliteDb.open(file, { readOnly: true });
  try {
    if (!(await db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'"))) return empty;
    const r = await db.get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1");
    return r ? { seq: Number(r.seq), hash: r.hash } : empty;
  } finally { await db.close(); }
}

/** Throws AuditSwitchRefused unless the target is ready and continues `from`. Reads only. Returns the target head. */
export async function checkAuditTarget(db: Db, from: Head): Promise<Head> {
  let head: Head | undefined;
  try {
    const h = await db.get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_head WHERE id = 1");
    if (h) head = { seq: Number(h.seq), hash: h.hash };
  } catch (e) {
    throw new AuditSwitchRefused(`the audit database cannot be read (${((e as Error).message || "error").slice(0, 120)}); check PP_DB_AUDIT_URL and that the audit migrations were run`);
  }
  if (!head) throw new AuditSwitchRefused("audit_head has no row: run the audit migrations on the target first");
  if (head.seq === 0 && head.hash !== AUDIT_GENESIS) throw new AuditSwitchRefused("audit_head of an empty log does not hold the genesis hash: repair the head row (AuditStore.adoptHead() on a verified copy) before switching");
  const at = async (seq: number) => (await db.get<{ hash: string }>("SELECT hash FROM audit_log WHERE seq = ?", [seq]))?.hash ?? null;
  if (head.seq > 0 && (await at(head.seq)) !== head.hash) throw new AuditSwitchRefused(`audit_head (seq ${head.seq}) does not match the log; run AuditStore.verify() and repair the head before switching`);
  const beyond = await db.get<{ s: number | string | null }>("SELECT MAX(seq) AS s FROM audit_log");
  if (beyond && beyond.s !== null && Number(beyond.s) > head.seq) throw new AuditSwitchRefused(`the log has entries beyond audit_head (seq ${head.seq}); run AuditStore.adoptHead() after checking the copy`);
  if (head.seq < from.seq) throw new AuditSwitchRefused(`the target holds ${head.seq} entries but the SQLite audit store holds ${from.seq}: copy the log first (npm run cutover) and call AuditStore.adoptHead()`);
  if (from.seq > 0 && (await at(from.seq)) !== from.hash) throw new AuditSwitchRefused(`entry ${from.seq} of the target is not the entry ${from.seq} of the SQLite audit store: the chains have forked; do not switch until the owner has explained why`);
  return head;
}

/**
 * Throws AuditSwitchRefused when the target lacks an audit migration of this release. An application user granted before S-256 may not read the
 * `migrations` table: that is accepted only while the release has nothing after the baseline, whose tables checkAuditTarget has already read.
 */
export async function checkAuditMigrations(db: Db): Promise<void> {
  const expected = auditMigrations().flatMap((m) => {
    const sql = typeof m.sql === "string" ? m.sql : m.sql[db.engine];
    return sql === undefined ? [] : [{ id: m.id, checksum: checksumOf(sql) }];
  });
  let state;
  try { state = await migrationGaps(db, expected); } catch (e) {
    if (expected.length === 1) return;
    throw new AuditSwitchRefused(`the migrations table of the audit database cannot be read (${((e as Error).message || "error").slice(0, 120)}); run the database migration job (db:migrate), then the grants (db-users)`);
  }
  if (state.drift.length) throw new AuditSwitchRefused(`the audit database applied a different version of these migrations: ${state.drift.join(", ")}`);
  if (state.pending.length) throw new AuditSwitchRefused(`the audit database is behind this release (not applied: ${state.pending.join(", ")}); run the database migration job (db:migrate) and start again`);
}

/**
 * Opens a handle from `PP_DB_AUDIT_<which>_URL`. Refusals name the variable, never its value.
 */
function openFromEnv(which: "audit" | "audit_redact", env: SecretEnv): { db: Db; cfg: MysqlConfig } {
  const url = which === "audit" ? "PP_DB_AUDIT_URL" : "PP_DB_AUDIT_REDACT_URL";
  let cfg;
  try { cfg = mysqlConfigFromEnv(which, env); } catch (e) { throw new AuditSwitchRefused((e as Error).message); }
  if (!cfg) {
    throw new AuditSwitchRefused(which === "audit" ? `${url} is not set`
      : `${url} is not set: erasure redaction needs its own database user (the application user cannot UPDATE audit rows, see docs/backend/AUDIT_STORE.md and DB_SECURITY.md). Set ${url} (and PP_DB_AUDIT_REDACT_PASSWORD) to the pp_audit_redact user`);
  }
  return { db: observeDb(new MysqlDb(cfg), { store: "audit" }), cfg };
}

/** Throws AuditSwitchRefused unless `redactor` can do what `redactFor` does to the target. Changes no row (an UPDATE that matches none still needs the privilege). */
export async function checkRedactorHandle(redactor: Db): Promise<void> {
  try {
    await redactor.get("SELECT seq FROM audit_head WHERE id = 1");
    await redactor.run("UPDATE audit_log SET redacted = redacted WHERE seq = 0");
  } catch (e) {
    throw new AuditSwitchRefused(`the audit redaction user cannot read the head and update audit rows (${((e as Error).message || "error").slice(0, 120)}); check PP_DB_AUDIT_REDACT_URL and its grants (scripts/audit-grants.ts)`);
  }
}

/**
 * Does the switch for `env`. `db` and `redactDb` are for tests (already open data-layer handles); a real start builds the MySQL handles from
 * PP_DB_AUDIT_URL (the application user) and PP_DB_AUDIT_REDACT_URL (the erasure user, a different user: the application user may only SELECT and
 * INSERT audit rows). Both are required: without the second one every erasure would fail on the missing UPDATE privilege and be retried forever.
 * Returns what it did; throws AuditSwitchRefused (after closing every handle it opened itself) when the target is not safe to switch to.
 */
export async function enableAuditStore(opts: { env?: SecretEnv; db?: Db; redactDb?: Db } = {}): Promise<AuditSwitchResult> {
  const env = opts.env ?? process.env;
  const mode = auditStoreModeFromEnv(env);
  if (mode === "sqlite") return { mode };
  if (auditWriterActive()) throw new AuditSwitchRefused("the audit writer is already switched in this process");
  const opened: Db[] = [];
  try {
    let db = opts.db ?? null;
    let appCfg: MysqlConfig | undefined;
    if (!db) { const o = openFromEnv("audit", env); db = o.db; appCfg = o.cfg; opened.push(db); }
    let redactor = opts.redactDb ?? null;
    if (!redactor) {
      const o = openFromEnv("audit_redact", env);
      redactor = o.db; opened.push(redactor);
      if (appCfg && appCfg.user === o.cfg.user && appCfg.host === o.cfg.host && (appCfg.port ?? 3306) === (o.cfg.port ?? 3306) && appCfg.database === o.cfg.database) {
        throw new AuditSwitchRefused("PP_DB_AUDIT_REDACT_URL names the same database user as PP_DB_AUDIT_URL: the redaction user must be a different user that alone may UPDATE audit rows");
      }
    }
    // every check first, against the file as it is: a refusal must not have migrated it
    await checkAuditTarget(db, await peekAuditHead());
    await checkAuditMigrations(db);
    await checkRedactorHandle(redactor);
    const from = await legacyHead(); // migrates, and settles the pre-split import, which still writes through audit(), before the writer changes
    const head = await checkAuditTarget(db, from); // again: that import may have added entries
    useAuditWriter(db, redactor);
    return { mode, engine: db.engine, head, legacyHead: from };
  } catch (e) {
    for (const h of opened) await h.close().catch(() => undefined);
    throw e;
  }
}
