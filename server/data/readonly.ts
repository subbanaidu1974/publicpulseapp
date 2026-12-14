/**
 * An optional read-only database for public reads (S-268).
 *
 * NO READ REPLICA IS PROVISIONED. Nothing here creates one: this is the switch that lets one be used later. It was rehearsed against a real MySQL
 * replica on one machine (scripts/read-perf-replica.ts; numbers and limits in docs/backend/READ_PERFORMANCE.md). Without the setting, every call
 * returns the primary handle and nothing changes. The replica stays off by default.
 *
 *   CIVIC_ISSUES_READ_DB_URL=mysql://reader:secret@host:3306/pp_issues     a MySQL user that has SELECT only (scripts/db-grants.ts can make one)
 *   CIVIC_ISSUES_READ_DB_URL=sqlite:/path/to/civic.issues.db                  a SQLite file, opened read-only (for tests and local checks)
 *
 * Only reads that tolerate a stale answer may use it (public lists and detail: they are already cached for up to a minute). A person's own
 * data, a read that decides a write, and anything inside a transaction use the primary. If the read-only database fails or does not answer within
 * CIVIC_<STORE>_READ_TIMEOUT_MS (default 2000), the read is repeated on the primary and the failure is logged, and the replica is left alone for a
 * few seconds, so a broken or frozen replica slows reads down and does not stop them.
 *
 * D8: A REPLICA MORE THAN 5 s BEHIND, OR STOPPED, IS NOT READ. While a URL is set, this process writes the primary database's own time into the
 * one row of read_heartbeat on the primary every second and reads that row back from the replica. The replica holds everything committed before
 * the time it shows, so it is read only while that time is at most MAX_LAG_MS before the primary's time now; otherwise, and until the first check
 * has passed, reads go to the primary. Both times come from the primary's clock, so no other clock has to agree with it. It fails closed: a check
 * that fails or hangs leaves the last time seen, which grows old. SHOW REPLICA STATUS is not used: it needs a privilege the reader does not have,
 * and its Seconds_Behind_Source read far less than the real delay under load (docs/backend/READ_PERFORMANCE.md).
 */
import { performance } from "node:perf_hooks";
import { log } from "../obs";
import { MysqlDb, parseMysqlUrl } from "./mysqlAdapter";
import { windowActive } from "./readOnlyWindow";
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

export interface FallbackOptions {
  /** A read the replica has not answered after this long goes to the primary (0: wait for ever). */
  timeoutMs?: number;
  /** After a failure the replica is not asked for this long, then by one read at a time until it answers again (0: ask it every time). */
  skipMs?: number;
  /** Asked before every read: false sends it to the primary. */
  usable?: () => boolean;
}

/** Fails after `ms`; the read itself cannot be cancelled and its late answer or error is dropped. */
function within<T>(read: Promise<T>, ms: number): Promise<T> {
  if (!ms) return read;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DbError("other", `read-only database did not answer in ${ms} ms`)), ms);
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Reads on `replica`, repeated on `primary` when the replica throws or is too slow. Writes and transactions are never sent to the replica. */
export function withFallback(replica: Db, primary: Db, onFail: (e: unknown) => void = (e) => log.warn("read-only database failed, using the primary", { error: e instanceof DbError ? e.kind : "other" }), opts: FallbackOptions = {}): Db {
  const { timeoutMs = 0, skipMs = 0, usable } = opts;
  let downUntil = 0, probing = false;
  const twice = async <T>(f: (d: Db) => Promise<T>): Promise<T> => {
    if (usable && !usable()) return f(primary);
    const down = downUntil !== 0;
    if (down && (probing || Date.now() < downUntil)) return f(primary);
    if (down) probing = true;
    try {
      const answer = await within(f(replica), timeoutMs);
      downUntil = 0;
      return answer;
    } catch (e) {
      if (skipMs) downUntil = Date.now() + skipMs;
      onFail(e);
      return f(primary);
    } finally { if (down) probing = false; }
  };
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

export const MAX_LAG_MS = 5000;
export const HEARTBEAT_MS = 1000;
/** The primary's clock in milliseconds since 1970. SQLite has no server, so it is this process's clock. */
async function primaryTime(db: Db): Promise<number> {
  if (db.engine !== "mysql") return Date.now();
  return Number((await db.get<{ t: number }>("SELECT TIMESTAMPDIFF(MICROSECOND, '1970-01-01', UTC_TIMESTAMP(3)) DIV 1000 AS t"))!.t);
}

export interface Heartbeat {
  /** True while what the replica holds is known to be at most `maxLagMs` old. */
  fresh(): boolean;
  /** One beat and one look at the replica (the timer does this; a call during one waits for that one). */
  check(): Promise<void>;
  stop(): Promise<void>;
}

/** The lag check of one replica. It starts at once; `everyMs: 0` leaves the timer out. */
export function heartbeat(replica: Db, primary: Db, opts: { maxLagMs?: number; everyMs?: number; timeoutMs?: number; paused?: () => boolean } = {}): Heartbeat {
  // paused: during the read-only window of the cutover nothing may change the stores, so no beat is written and the primary is read
  const { maxLagMs = MAX_LAG_MS, everyMs = HEARTBEAT_MS, timeoutMs = READ_TIMEOUT_MS, paused = windowActive } = opts;
  let clock: { time: number; at: number } | null = null; // the primary's time, and this process's monotonic time when it was asked for
  let seen: number | null = null; // the beat the replica showed last
  let checks = 0, said: boolean | null = null, stopped = false;
  let running: Promise<void> | null = null;
  const fresh = (): boolean => !stopped && clock !== null && seen !== null && clock.time + (performance.now() - clock.at) - seen <= maxLagMs;
  const once = async (): Promise<void> => {
    try {
      const at = performance.now();
      const time = await within(primaryTime(primary), timeoutMs);
      clock = { time, at };
      if (!paused()) await within(primary.upsert("read_heartbeat", { id: 1, at: time }, ["id"]), timeoutMs);
      const row = await within(replica.get<{ at: number }>("SELECT at FROM read_heartbeat WHERE id = 1"), timeoutMs);
      if (row) seen = Number(row.at);
    } catch { /* nothing learnt: what was seen grows old and the replica is left alone */ }
    const now = fresh();
    // the first checks of a process may find the beat of the last run, so "behind" is said only if it lasts
    if (!stopped && now !== said && (now || ++checks > 2)) {
      said = now;
      if (now) log.info("read-only database is current, public reads use it");
      else log.warn("read-only database is behind or does not answer, public reads use the primary", { maxLagMs });
    }
  };
  const check = (): Promise<void> => (running ??= once().finally(() => { running = null; }));
  const timer = everyMs ? setInterval(() => void check(), everyMs) : null;
  timer?.unref();
  void check();
  return { fresh, check, stop: async () => { stopped = true; if (timer) clearInterval(timer); await running; } };
}

export const READ_TIMEOUT_MS = 2000;
export const READ_SKIP_MS = 10_000;
const opened = new Map<string, { url: string; db: Db; primary?: Db; pub?: Db; beat?: Heartbeat }>();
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
  const have0 = opened.get(store);
  let have = have0;
  if (!have || have.url !== url) {
    try { have = { url, db: openReadOnly(url) }; } catch (e) { log.warn("read-only database not opened, using the primary", { store, error: (e as Error).message.replace(/\/\/[^@/]*@/, "//***@") }); return primary; }
    void have0?.beat?.stop().then(() => have0.db.close()).catch(() => undefined);
    opened.set(store, have);
  }
  if (have.primary !== primary) { // one wrapper per store, so that "the replica is down" is remembered from one request to the next
    const timeoutMs = Number(env[`CIVIC_${store.toUpperCase()}_READ_TIMEOUT_MS`]) || READ_TIMEOUT_MS;
    void have.beat?.stop();
    have.primary = primary;
    const beat = (have.beat = heartbeat(have.db, primary, { timeoutMs }));
    have.pub = withFallback(have.db, primary, undefined, { timeoutMs, skipMs: READ_SKIP_MS, usable: beat.fresh });
  }
  return have.pub!;
}

/** Runs the lag check of every open read-only database now (tests and the rehearsal). */
export async function checkReplicasNow(): Promise<void> {
  await Promise.all([...opened.values()].map((o) => o.beat?.check()));
}

export async function closeReadOnlyForTests(): Promise<void> {
  for (const { db, beat } of opened.values()) { await beat?.stop(); await db.close().catch(() => undefined); }
  opened.clear();
}
