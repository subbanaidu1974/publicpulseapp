/**
 * Runs a test file against the application with identity, issues, survey and audit on MySQL (S-250 to S-253, S-271).
 *
 * The switched-store registry is replaced, so asyncBridge.ts answers identity, issues and survey with a MySQL handle, and the audit writer is
 * pointed at a MySQL audit database. `resetDbForTests()` marks the databases stale; the next statement of a store first empties its database
 * and copies what a freshly migrated SQLite store holds (the rows migrations seed), as the cutover copy does.
 */
import { afterAll, inject, vi } from "vitest";

const state = vi.hoisted(() => ({ handles: {} as Record<string, unknown>, onReset: () => {} }));
vi.mock("../../../server/civic/core/switchedStores", () => {
  const override = new Map<string, unknown>();
  return {
    switchedDb: (name: string) => override.get(name) ?? state.handles[name] ?? null,
    switchedStoreNames: () => ["identity", "issues", "survey"],
    useStoreDb: (name: string, db: unknown) => { override.set(name, db); },
    clearSwitchedStores: () => { override.clear(); state.onReset(); },
  };
});

import { migrate, useAuditWriter } from "../../../server/civic/core";
import { getStore } from "../../../server/civic/core/stores";
import { AUDIT_GENESIS, MysqlDb, SqliteDb, copyTables, ident, type Db, type Param } from "../../../server/data";
import { foreignKeyOrder } from "../../../server/data/cutover";
import { STORES, databaseName, serverConfig, type Store } from "./databases";

process.env.PP_MYSQL_APP = "1";
const url = process.env.MYSQL_TEST_URL!;
const worker = Number(process.env.VITEST_POOL_ID) || 1;

const tablesNow = async (db: MysqlDb) => (await db.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> 'migrations'")).map((r) => r.n);
const triggersNow = async (db: MysqlDb) => (await db.all<{ n: string }>("SELECT trigger_name AS n FROM information_schema.triggers WHERE trigger_schema = DATABASE()")).map((r) => r.n);
/** What the migrations made, per database, taken before a test can have added to it. */
const baseline = new Map<Store, { tables: Set<string>; triggers: Set<string> }>();

async function refill(store: Store, target: MysqlDb): Promise<void> {
  let base = baseline.get(store);
  if (!base) baseline.set(store, base = { tables: new Set(await tablesNow(target)), triggers: new Set(await triggersNow(target)) });
  for (const t of (await triggersNow(target)).filter((n) => !base.triggers.has(n))) await target.exec(`DROP TRIGGER \`${ident(t)}\``);
  for (const t of (await tablesNow(target)).filter((n) => !base.tables.has(n))) await target.exec(`DROP TABLE \`${ident(t)}\``);
  const have = await tablesNow(target);
  const used = await target.all<{ t: string }>(have.map((t) => `(SELECT '${ident(t)}' AS t FROM \`${t}\` LIMIT 1)`).join(" UNION ALL "));
  const dirty = used.map((r) => r.t).filter((t) => t !== "audit_head");
  if (dirty.length) await target.exec(["SET FOREIGN_KEY_CHECKS = 0", ...dirty.map((t) => `TRUNCATE TABLE \`${t}\``)].join("; "));
  if (store === "audit") { await target.run("UPDATE audit_head SET seq = 0, hash = ? WHERE id = 1", [AUDIT_GENESIS]); return; }
  migrate();
  const source = new SqliteDb(getStore(store), false);
  const filled: string[] = [];
  for (const t of have) if (await source.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", [t]) && await source.get(`SELECT 1 AS x FROM ${ident(t)} LIMIT 1`)) filled.push(t);
  if (filled.length) await copyTables(source, target, await foreignKeyOrder(target, filled));
}

/** A store handle that empties and refills its database before the first statement after a reset. */
class FreshDb implements Db {
  readonly engine = "mysql" as const;
  stale = true;
  private ready: Promise<void> = Promise.resolve();
  private busy = new Set<Promise<unknown>>();
  /**
   * Tests start hundreds of statements at once (500 sign-ups, 25 simulated hours of job ticks), more than the pool's queue of 200 takes before it
   * refuses. Those above this number wait here, in order.
   */
  private free = 100;
  private waiting: (() => void)[] = [];
  constructor(private store: Store, readonly real: MysqlDb) {}
  private async use<T>(op: () => Promise<T>): Promise<T> {
    if (this.stale) {
      this.stale = false;
      const before = [...this.busy]; // statements of the test before this one finish first
      this.ready = this.ready.catch(() => undefined).then(async () => { await Promise.allSettled(before); await refill(this.store, this.real); });
    }
    // waiting and queued ones count as busy too: a later refill must not run beside them
    const p = this.ready.then(() => this.queued(op));
    this.busy.add(p);
    try { return await p; } finally { this.busy.delete(p); }
  }
  private async queued<T>(op: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((next) => { this.waiting.push(next); });
    try { return await op(); } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.free++;
    }
  }
  get<T>(sql: string, p?: Param[]) { return this.use(() => this.real.get<T>(sql, p)); }
  all<T>(sql: string, p?: Param[]) { return this.use(() => this.real.all<T>(sql, p)); }
  run(sql: string, p?: Param[]) { return this.use(() => this.real.run(sql, p)); }
  exec(sql: string) { return this.use(() => this.real.exec(sql)); }
  tx<T>(fn: (tx: Db) => Promise<T>, opts?: { retries?: number }) { return this.use(() => this.real.tx(fn, opts)); }
  upsert(table: string, row: Record<string, Param>, keys: string[], update?: string[] | "none") { return this.use(() => this.real.upsert(table, row, keys, update)); }
  forUpdate(sql: string) { return this.real.forUpdate(sql); }
  async close() { /* the harness closes the pool after the file */ }
}

const run = inject("mysqlRun");
// The 10 s connection wait deadline (S-302) is off here: the fake-clock job test advances 25 hours at once, which would fire the deadline of every queued call. The deadline has its own tests (tests/backend/dbDeadline.test.ts).
const dbs = Object.fromEntries(STORES.map((s) => [s, new FreshDb(s, new MysqlDb({ ...serverConfig(url), database: databaseName(run, worker, s), poolSize: 4, waitMs: 0 }))])) as Record<Store, FreshDb>;
/** What the application is given: a new object after every reset, as resetDbForTests gives on SQLite (code remembers per handle what it has written). */
const handle = (d: FreshDb): Db => ({
  engine: d.engine, get: (sql, p) => d.get(sql, p), all: (sql, p) => d.all(sql, p), run: (sql, p) => d.run(sql, p), exec: (sql) => d.exec(sql),
  tx: (fn, opts) => d.tx(fn, opts), upsert: (t, row, keys, update) => d.upsert(t, row, keys, update), forUpdate: (sql) => d.forUpdate(sql), close: () => d.close(),
});
const give = () => { for (const s of STORES) if (s !== "audit") state.handles[s] = handle(dbs[s]); };
give();
state.onReset = () => { for (const d of Object.values(dbs)) d.stale = true; give(); useAuditWriter(dbs.audit); };
useAuditWriter(dbs.audit);

afterAll(async () => { for (const d of Object.values(dbs)) await d.real.close(); });
