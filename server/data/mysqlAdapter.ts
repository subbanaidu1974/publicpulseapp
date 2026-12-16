import { isIP } from "node:net";
import mysql, { type Pool, type PoolConnection, type PoolOptions } from "mysql2/promise";
import { DbBusyError, DbError, ident, type Db, type Param, type RunResult } from "./types";

export interface MysqlConfig {
  host: string; port?: number; user: string; password: string; database: string;
  /** Connections per instance (default 10). */
  poolSize?: number;
  /** Calls that may wait for a connection before the next one is refused (default 5000). */
  queueLimit?: number;
  /**
   * How long a call may wait for a free connection before it is refused with DbBusyError (S-302, decision L4). Milliseconds; 0 turns the
   * deadline off. Without it the setting PP_DB_CONNECT_WAIT_SECONDS decides (default 10 seconds).
   */
  waitMs?: number;
  /** TLS. Always on for another machine (it cannot be switched off); optional, and off by default, for a database on this machine. */
  ssl?: boolean;
  /** PEM text of the certificate authority that signed the server certificate; without it the system authorities are used. */
  ca?: string;
}

/** The connection wait deadline in milliseconds from PP_DB_CONNECT_WAIT_SECONDS: unset or invalid is 10 s, 0 is off (S-302). */
export function connectWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.PP_DB_CONNECT_WAIT_SECONDS ?? "").trim();
  const n = Number(raw);
  return raw === "" || !Number.isFinite(n) || n < 0 ? 10_000 : Math.round(n * 1000);
}

export const isLoopbackHost = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "::1";

/**
 * The TLS settings of a connection (S-272); undefined means unencrypted, which is only possible on this machine. For another machine the
 * certificate chain AND the host name are checked. mysql2 checks the name only when asked (`verifyIdentity`), and cannot check it for a
 * bare IP address, so another machine must be named by a host name that is in its certificate.
 */
export function tlsOptions(cfg: Pick<MysqlConfig, "host" | "ssl" | "ca">): { rejectUnauthorized: true; verifyIdentity?: true; ca?: string } | undefined {
  const local = isLoopbackHost(cfg.host);
  const prod = process.env.NODE_ENV === "production" || process.env.CIVIC_ENV === "production"; // S-272: no unencrypted connection in production, even to this machine
  if (prod && cfg.ssl === false) throw new Error(`TLS cannot be switched off in production (database host ${cfg.host})`);
  if (!local && cfg.ssl === false) throw new Error(`TLS cannot be switched off for the database host ${cfg.host}`);
  if (!local && isIP(cfg.host)) throw new Error(`name the database host ${cfg.host} by its host name: the server certificate cannot be checked against an address`);
  if (!(cfg.ssl ?? (!local || prod))) return undefined;
  return { rejectUnauthorized: true, ...(local ? {} : { verifyIdentity: true as const }), ...(cfg.ca ? { ca: cfg.ca } : {}) };
}

/** Parse mysql://user:pass@host:port/database (test and deployment configuration). */
export function parseMysqlUrl(url: string, database?: string): MysqlConfig {
  const u = new URL(url);
  return { host: u.hostname.replace(/^\[(.*)\]$/, "$1"), port: u.port ? Number(u.port) : 3306, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: database ?? (u.pathname.replace(/^\//, "") || "mysql") };
}

/** Raised by the server or the driver, as opposed to an error the application threw inside a transaction. */
function isEngineError(e: unknown): boolean {
  const err = (e ?? {}) as { code?: unknown; errno?: unknown; sqlState?: unknown; fatal?: unknown };
  return typeof err.errno === "number" || typeof err.sqlState === "string" || err.fatal !== undefined || /^(ER_|PROTOCOL_|ECONN|ETIMEDOUT|EPIPE)/.test(String(err.code ?? ""));
}

function toDbError(e: unknown): DbError {
  if (e instanceof DbError) return e;
  const err = e as { code?: string; errno?: number; message?: string };
  const code = err.errno ?? err.code;
  let kind: DbError["kind"] = "other";
  switch (err.errno) {
    case 1062: kind = "unique"; break;
    case 1451: case 1452: kind = "foreign_key"; break;
    case 1048: kind = "not_null"; break;
    case 3819: kind = "check"; break;
    case 1213: kind = "deadlock"; break;
    case 1205: kind = "lock_timeout"; break;
  }
  return new DbError(kind, String(err.message ?? e), code, e);
}

/**
 * A connection that never finished its handshake has sent no statement, so opening it again is safe. mysql2 reports this as "connect ETIMEDOUT"
 * (the code alone is not enough: a timeout during a statement must never be repeated).
 */
export const isConnectTimeout = (e: unknown): boolean => /^connect ETIMEDOUT/.test(String((e as { message?: string } | null)?.message ?? ""));
export async function retryConnect<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (e) { if (!isConnectTimeout(e) || n >= attempts) throw e; }
  }
}

const bind = (p?: Param[]): (string | number | bigint | null)[] => (p ?? []).map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v));

function upsertSql(table: string, row: Record<string, Param>, keys: string[], update?: string[] | "none"): { sql: string; params: Param[] } {
  const cols = Object.keys(row).map(ident);
  if (!cols.length) throw new Error("upsert needs at least one column");
  for (const k of keys) if (!cols.includes(ident(k))) throw new Error(`upsert key "${k}" is not in the row`);
  const set = update === "none" ? null : (update ?? cols.filter((c) => !keys.includes(c))).map(ident);
  // "none" and an empty update list both become a no-op assignment of the first key to itself (not INSERT IGNORE, which would hide unrelated errors).
  const tail = !set || !set.length ? `${keys[0]} = ${ident(table)}.${keys[0]}` : set.map((c) => `${c} = new_row.${c}`).join(", ");
  return { sql: `INSERT INTO ${ident(table)} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) AS new_row ON DUPLICATE KEY UPDATE ${tail}`, params: cols.map((c) => row[c]) };
}

/** Anything a statement can be sent on: a pooled connection, or the pool seen through the wait deadline. */
interface Exec { query(sql: string, params?: unknown[]): Promise<unknown> }

async function run1(x: Exec, sql: string, p?: Param[]): Promise<RunResult> {
  try {
    const [r] = (await retryConnect(() => x.query(sql, bind(p)))) as [unknown];
    const h = r as { affectedRows?: number; insertId?: number };
    return { changes: Number(h.affectedRows ?? 0), lastId: /^\s*insert/i.test(sql) && h.insertId ? Number(h.insertId) : null };
  } catch (e) { throw toDbError(e); }
}

/** A handle on ONE connection inside a transaction; tx() opens a savepoint. */
class MysqlTx implements Db {
  readonly engine = "mysql" as const;
  private sp = 0;
  constructor(private c: PoolConnection) {}
  async get<T>(sql: string, p?: Param[]) { const rows = await this.all<T>(sql, p); return rows[0]; }
  async all<T>(sql: string, p?: Param[]) { try { const [r] = await this.c.query(sql, bind(p)); return r as T[]; } catch (e) { throw toDbError(e); } }
  run(sql: string, p?: Param[]) { return run1(this.c, sql, p); }
  async exec(sql: string) { try { await this.c.query(sql); } catch (e) { throw toDbError(e); } }
  async upsert(table: string, row: Record<string, Param>, keys: string[], update?: string[] | "none") { const u = upsertSql(table, row, keys, update); return run1(this.c, u.sql, u.params); }
  forUpdate(sql: string) { return sql + " FOR UPDATE"; }
  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    const name = "sp_" + this.sp++;
    await this.c.query("SAVEPOINT " + name);
    try { const r = await fn(this); await this.c.query("RELEASE SAVEPOINT " + name); return r; }
    catch (e) { try { await this.c.query("ROLLBACK TO SAVEPOINT " + name); } catch { /* connection gone */ } throw e; }
    finally { this.sp--; }
  }
  async close() { /* the owner releases */ }
}

export class MysqlDb implements Db {
  readonly engine = "mysql" as const;
  private pool: Pool;
  private opts: PoolOptions;
  constructor(cfg: MysqlConfig) {
    const opts: PoolOptions = {
      host: cfg.host, port: cfg.port ?? 3306, user: cfg.user, password: cfg.password, database: cfg.database,
      // A burst waits for a connection instead of failing: with a queue of 200, the agreed load of 300 requests at once was refused (S-271).
      // The queue is still bounded, so a database that stops answering cannot take all the memory.
      connectionLimit: cfg.poolSize ?? 10, waitForConnections: true, queueLimit: cfg.queueLimit ?? 5000, connectTimeout: 10_000,
      charset: "utf8mb4", timezone: "Z",
      // CLIENT_FOUND_ROWS: an UPDATE that sets a column to its current value still counts as a matched row, as in SQLite.
      flags: ["+FOUND_ROWS"],
      // Counts and ids as numbers; no BigInt surprises. Timestamps are text columns (see types.ts), so nothing is converted.
      supportBigNumbers: true, bigNumberStrings: false, dateStrings: true, decimalNumbers: true,
      ssl: tlsOptions(cfg),
    };
    this.opts = opts;
    this.pool = mysql.createPool(opts);
    this.waitMs = cfg.waitMs ?? connectWaitMs();
    // The pool seen through the wait deadline: every statement that is not inside a transaction goes through it.
    this.viaPool = { query: async (sql, params) => { const c = await this.acquire(); try { return await c.query(sql, params); } finally { c.release(); } } };
  }
  private waitMs: number;
  private viaPool: Exec;
  /**
   * A connection from the pool, or DbBusyError when none is free within the deadline (S-302). The pool itself would queue up to 5000 calls with no
   * time limit. A call that gave up stays in the pool's queue (mysql2 cannot withdraw it): when its turn comes the connection is handed straight back.
   */
  private acquire(): Promise<PoolConnection> {
    const ms = this.waitMs;
    if (!(ms > 0)) return retryConnect(() => this.pool.getConnection());
    return new Promise<PoolConnection>((resolve, reject) => {
      let over = false;
      const timer = setTimeout(() => { over = true; reject(new DbBusyError(ms)); }, ms);
      retryConnect(() => this.pool.getConnection()).then(
        (c) => { clearTimeout(timer); if (over) c.release(); else resolve(c); },
        (e) => { clearTimeout(timer); if (!over) reject(e); },
      );
    });
  }
  async get<T>(sql: string, p?: Param[]) { const rows = await this.all<T>(sql, p); return rows[0]; }
  async all<T>(sql: string, p?: Param[]) { try { const [r] = await retryConnect(() => this.viaPool.query(sql, bind(p))) as [unknown]; return r as T[]; } catch (e) { throw toDbError(e); } }
  run(sql: string, p?: Param[]) { return run1(this.viaPool, sql, p); }
  async exec(sql: string) {
    // Multi-statement text needs its own connection with multipleStatements on.
    let c: mysql.Connection;
    try { c = await retryConnect(() => mysql.createConnection({ host: this.opts.host, port: this.opts.port, user: this.opts.user, password: this.opts.password, database: this.opts.database, charset: "utf8mb4", ssl: this.opts.ssl, multipleStatements: true })); }
    catch (e) { throw toDbError(e); }
    try { await c.query(sql); } catch (e) { throw toDbError(e); } finally { await c.end(); }
  }
  async upsert(table: string, row: Record<string, Param>, keys: string[], update?: string[] | "none") { const u = upsertSql(table, row, keys, update); return run1(this.viaPool, u.sql, u.params); }
  forUpdate(sql: string) { return sql + " FOR UPDATE"; }
  async tx<T>(fn: (tx: Db) => Promise<T>, opts: { retries?: number } = {}): Promise<T> {
    const attempts = Math.max(1, opts.retries ?? 3);
    for (let n = 1; ; n++) {
      let c: PoolConnection;
      try { c = await this.acquire(); } catch (e) { throw toDbError(e); }
      try {
        await c.query("START TRANSACTION");
        const r = await fn(new MysqlTx(c));
        await c.query("COMMIT");
        return r;
      } catch (e) {
        try { await c.query("ROLLBACK"); } catch { /* connection gone */ }
        if (!(e instanceof DbError) && !isEngineError(e)) throw e; // the application's own error reaches the caller unchanged, as on SQLite
        const de = toDbError(e);
        if ((de.kind === "deadlock" || de.kind === "lock_timeout") && n < attempts) { await new Promise((r) => setTimeout(r, 20 * n + Math.random() * 30)); continue; }
        throw de;
      } finally { c.release(); }
    }
  }
  /** Advisory lock for jobs that must run on one server at a time (migrations). Returns a release function, or null when not obtained in time. */
  async lock(name: string, seconds = 60): Promise<(() => Promise<void>) | null> {
    const c = await this.acquire();
    const [r] = await c.query("SELECT GET_LOCK(?, ?) AS got", [name, seconds]);
    if (!(r as { got: number }[])[0]?.got) { c.release(); return null; }
    return async () => { try { await c.query("SELECT RELEASE_LOCK(?)", [name]); } finally { c.release(); } };
  }
  async close() { await this.pool.end(); }
}
