/**
 * An optional read-only database for public reads (S-268).
 *
 * NO READ REPLICA EXISTS. Nothing here creates one, and nothing here has been run against a real replica: this is the switch that lets one be used
 * later, tested only against the same database (SQLite file or the same MySQL server) opened read-only. Without the setting, every call returns the
 * primary handle and nothing changes.
 *
 *   CIVIC_ISSUES_READ_DB_URL=mysql://reader:secret@host:3306/pp_issues     a MySQL user that has SELECT only (scripts/db-grants.ts can make one)
 *   CIVIC_ISSUES_READ_DB_URL=sqlite:/path/to/civic.issues.db                  a SQLite file, opened read-only (for tests and local checks)
 *
 * Only reads that tolerate a stale answer may use it (public lists and detail: they are already cached for up to a minute). A person's own
 * data, a read that decides a write, and anything inside a transaction use the primary. If the read-only database fails, the read is repeated
 * on the primary and the failure is logged, so a broken replica slows reads down and does not stop them.
 */
import { log } from "../obs";
import { MysqlDb, parseMysqlUrl } from "./mysqlAdapter";
import { SqliteDb } from "./sqliteAdapter";
import { DbError, type Db, type Param } from "./types";

const READ = /^\s*(?:\(\s*)*(select|with|explain|show|describe)\b/i;

/** The same database that refuses everything but reads: a statement must start with SELECT, WITH, EXPLAIN, SHOW or DESCRIBE and have no second statement. */
export function readOnly(db: Db): Db {
  const refuse = (what: string): never => { throw new DbError("other", `read-only handle: ${what} is refused`); };
  const check = (sql: string): void => { if (!READ.test(sql) || /;\s*\S/.test(sql)) refuse("this statement"); };
  const wrap = (inner: Db): Db => ({
    engine: inner.engine,
    get: <T>(sql: string, p?: Param[]) => { check(sql); return inner.get<T>(sql, p); },
    all: <T>(sql: string, p?: Param[]) => { check(sql); return inner.all<T>(sql, p); },
    run: async () => refuse("a write"),
    exec: async () => refuse("exec"),
    upsert: async () => refuse("an upsert"),
    forUpdate: () => refuse("a row lock"),
    tx: <T>(fn: (tx: Db) => Promise<T>) => inner.tx((t) => fn(wrap(t))),
    close: () => inner.close(),
  });
  return wrap(db);
}

/** Reads on `replica`, repeated on `primary` when the replica throws. Writes and transactions are never sent to the replica. */
export function withFallback(replica: Db, primary: Db, onFail: (e: unknown) => void = (e) => log.warn("read-only database failed, using the primary", { error: e instanceof DbError ? e.kind : "other" })): Db {
  const twice = async <T>(f: (d: Db) => Promise<T>): Promise<T> => { try { return await f(replica); } catch (e) { onFail(e); return f(primary); } };
  return {
    engine: primary.engine,
    get: <T>(sql: string, p?: Param[]) => twice((d) => d.get<T>(sql, p)),
    all: <T>(sql: string, p?: Param[]) => twice((d) => d.all<T>(sql, p)),
    run: (sql, p) => primary.run(sql, p),
    exec: (sql) => primary.exec(sql),
    upsert: (t, r, k, u) => primary.upsert(t, r, k, u),
    forUpdate: (sql) => primary.forUpdate(sql),
    tx: (fn, o) => primary.tx(fn, o),
    close: () => primary.close(),
  };
}

const opened = new Map<string, { url: string; db: Db }>();
export function envName(store: string): string { return `CIVIC_${store.toUpperCase()}_READ_DB_URL`; }

/** The read-only handle named by the environment, or null. Opened once per URL. */
export function openReadOnly(url: string): Db {
  if (/^sqlite:/i.test(url)) return readOnly(SqliteDb.open(url.replace(/^sqlite:/i, ""), { readOnly: true }));
  if (/^mysql:/i.test(url)) return readOnly(new MysqlDb({ ...parseMysqlUrl(url), poolSize: 4 }));
  throw new Error("a read-only database URL starts with mysql: or sqlite:");
}

/** The handle for a public read of `store` ("issues", ...): the read-only database when one is configured (with the primary as fallback), else `primary`. */
export function publicReadDb(store: string, primary: Db, env: NodeJS.ProcessEnv = process.env): Db {
  const url = (env[envName(store)] ?? "").trim();
  if (!url) return primary;
  let have = opened.get(store);
  if (!have || have.url !== url) {
    try { have = { url, db: openReadOnly(url) }; } catch (e) { log.warn("read-only database not opened, using the primary", { store, error: (e as Error).message.replace(/\/\/[^@/]*@/, "//***@") }); return primary; }
    opened.set(store, have);
  }
  return withFallback(have.db, primary);
}

export async function closeReadOnlyForTests(): Promise<void> {
  for (const { db } of opened.values()) await db.close().catch(() => undefined);
  opened.clear();
}
