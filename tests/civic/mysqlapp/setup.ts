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

async function refill(store: Store, target: MysqlDb): Promise<void> {
  const have = (await target.all<{ n: string }>("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> 'migrations'")).map((r) => r.n);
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
  constructor(private store: Store, readonly real: MysqlDb) {}
  private async use<T>(op: () => Promise<T>): Promise<T> {
    if (this.stale) {
      this.stale = false;
      const before = [...this.busy]; // statements of the test before this one finish first
      this.ready = this.ready.catch(() => undefined).then(async () => { await Promise.allSettled(before); await refill(this.store, this.real); });
    }
    await this.ready;
    const p = op();
    this.busy.add(p);
    try { return await p; } finally { this.busy.delete(p); }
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
const dbs = Object.fromEntries(STORES.map((s) => [s, new FreshDb(s, new MysqlDb({ ...serverConfig(url), database: databaseName(run, worker, s), poolSize: 6 }))])) as Record<Store, FreshDb>;
for (const s of STORES) if (s !== "audit") state.handles[s] = dbs[s];
state.onReset = () => { for (const d of Object.values(dbs)) d.stale = true; useAuditWriter(dbs.audit); };
useAuditWriter(dbs.audit);

afterAll(async () => { for (const d of Object.values(dbs)) await d.real.close(); });
