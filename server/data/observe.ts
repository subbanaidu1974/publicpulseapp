import { performance } from "node:perf_hooks";
import { log } from "../obs";
import { DbError, type Db, type Param } from "./types";

/**
 * Timing around a `Db` (S-267): every call is counted per store, and one that takes CIVIC_SLOW_QUERY_MS (default 500; 0 = never) or longer is
 * logged with its statement text. Parameters are never logged, and quoted or numeric literals written into a statement are masked too. Errors
 * are counted by their portable kind only: engine messages can quote row values. The time is what the caller waited, so on SQLite it includes
 * waiting for the one connection, and on MySQL waiting for a pooled connection or a row lock.
 *
 * Wrap a handle after migrating it (the migration runner needs the engine's own class for its lock).
 */
export interface SlowQuery { store: string; ms: number; sql: string }
export interface ObserveOptions {
  /** low-cardinality name of the database: "shared", "issues", ... */
  store: string;
  slowMs?: number;
  now?: () => number;
  onSlow?: (q: SlowQuery) => void;
}

interface StoreStats { queries: number; slow: number; seconds: number; errors: Map<string, number> }
const stats = new Map<string, StoreStats>();
export function resetDbStatsForTests(): void { stats.clear(); }

const statsOf = (store: string): StoreStats => {
  let s = stats.get(store);
  if (!s) { s = { queries: 0, slow: 0, seconds: 0, errors: new Map() }; stats.set(store, s); }
  return s;
};

export function slowQueryMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CIVIC_SLOW_QUERY_MS ?? "").trim();
  const n = Number(raw);
  return raw === "" || !Number.isFinite(n) ? 500 : Math.max(0, n);
}

/** Statement text fit for a log: one line, literals masked, bounded. */
export function scrubSql(sql: string): string {
  return sql
    .replace(/'(?:[^'\\]|\\.|'')*'?/g, "?")
    .replace(/"(?:[^"\\]|\\.|"")*"?/g, "?")
    .replace(/\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** The same database with timing. Statements inside a transaction are timed one by one. */
export function observeDb(db: Db, opts: ObserveOptions): Db {
  const slowMs = opts.slowMs ?? slowQueryMs();
  const now = opts.now ?? (() => performance.now());
  const onSlow = opts.onSlow ?? ((q: SlowQuery) => log.warn("slow query", { store: q.store, ms: q.ms, sql: q.sql }));
  statsOf(opts.store);

  async function timed<T>(sql: () => string, run: () => Promise<T>): Promise<T> {
    const t0 = now();
    try { return await run(); }
    catch (e) {
      const kind = e instanceof DbError ? e.kind : "other";
      const errors = statsOf(opts.store).errors;
      errors.set(kind, (errors.get(kind) ?? 0) + 1);
      throw e;
    } finally {
      const ms = now() - t0;
      const s = statsOf(opts.store);
      s.queries++; s.seconds += ms / 1000;
      if (slowMs > 0 && ms >= slowMs) { s.slow++; onSlow({ store: opts.store, ms: Math.round(ms), sql: scrubSql(sql()) }); }
    }
  }

  const wrap = (inner: Db): Db => ({
    engine: inner.engine,
    get: <T>(sql: string, p?: Param[]) => timed(() => sql, () => inner.get<T>(sql, p)),
    all: <T>(sql: string, p?: Param[]) => timed(() => sql, () => inner.all<T>(sql, p)),
    run: (sql: string, p?: Param[]) => timed(() => sql, () => inner.run(sql, p)),
    exec: (sql: string) => timed(() => sql, () => inner.exec(sql)),
    upsert: (table, row, keys, update) => timed(() => `upsert ${table} (${Object.keys(row).join(", ")})`, () => inner.upsert(table, row, keys, update)),
    tx: <T>(fn: (tx: Db) => Promise<T>, o?: { retries?: number }) => inner.tx((t) => fn(wrap(t)), o),
    forUpdate: (sql: string) => inner.forUpdate(sql),
    close: () => inner.close(),
  });
  return wrap(db);
}

/** /metrics lines for every observed database. */
export function dbMetricLines(): string[] {
  const rows = [...stats].sort(([a], [b]) => a.localeCompare(b));
  const out = ["# HELP pulse_db_queries_total Calls on an observed database.", "# TYPE pulse_db_queries_total counter"];
  for (const [store, s] of rows) out.push(`pulse_db_queries_total{store="${store}"} ${s.queries}`);
  out.push("# HELP pulse_db_query_seconds_total Time callers waited on those calls.", "# TYPE pulse_db_query_seconds_total counter");
  for (const [store, s] of rows) out.push(`pulse_db_query_seconds_total{store="${store}"} ${s.seconds.toFixed(6)}`);
  out.push("# HELP pulse_db_slow_queries_total Calls at or over CIVIC_SLOW_QUERY_MS.", "# TYPE pulse_db_slow_queries_total counter");
  for (const [store, s] of rows) out.push(`pulse_db_slow_queries_total{store="${store}"} ${s.slow}`);
  out.push("# HELP pulse_db_query_errors_total Failed calls by kind.", "# TYPE pulse_db_query_errors_total counter");
  for (const [store, s] of rows) for (const [kind, n] of [...s.errors].sort()) out.push(`pulse_db_query_errors_total{store="${store}",kind="${kind}"} ${n}`);
  return out;
}
