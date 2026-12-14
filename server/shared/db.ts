/**
 * The shared operations store used when more than one app server runs (S-266, S-264, S-267). Configured by ONE of:
 *   CIVIC_SHARED_DB       path of a SQLite file (servers on one machine)
 *   CIVIC_SHARED_DB_URL   mysql://user:password@host:port/database
 * Unset (the default) means a single server: nothing here is opened and behaviour is as before.
 * Set it only when the servers also share the civic stores: a job that runs on one server does the work for all of them.
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { migrate, MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../data";
import { sharedMigrations } from "../data/schema/shared";
import { observeDb } from "../data/observe";
import { readSecret, type SecretEnv } from "../data/secrets";

export type SharedConfig = { engine: "sqlite"; file: string } | { engine: "mysql"; url: string };

export function sharedConfig(env: NodeJS.ProcessEnv = process.env): SharedConfig | null {
  if (env.CIVIC_SHARED_DB_URL) return { engine: "mysql", url: env.CIVIC_SHARED_DB_URL };
  if (env.CIVIC_SHARED_DB) return { engine: "sqlite", file: env.CIVIC_SHARED_DB };
  return null;
}
export const sharedConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => sharedConfig(env) !== null;

/** PP_DB_TLS_CA (the certificate authority of the database server), when set, for the MySQL stores opened here and by the idempotency record. */
export function mysqlCa(env: SecretEnv = process.env): { ca?: string } {
  const file = readSecret("PP_DB_TLS_CA", env);
  return file ? { ca: fs.readFileSync(file, "utf8") } : {};
}

/** Opens and migrates a shared store. The caller closes it. */
export async function openSharedDb(cfg: SharedConfig, env: NodeJS.ProcessEnv = process.env): Promise<Db> {
  let db: Db;
  if (cfg.engine === "mysql") db = new MysqlDb({ ...parseMysqlUrl(cfg.url), ...mysqlCa(env), poolSize: Math.max(1, Number(env.CIVIC_SHARED_DB_POOL) || 4) });
  else { fs.mkdirSync(path.dirname(path.resolve(cfg.file)), { recursive: true }); db = SqliteDb.open(cfg.file); }
  try {
    // Several servers may start at once. On a SQLite file the loser of the race waits without blocking its event loop and looks again.
    for (let attempt = 1; ; attempt++) {
      try { await migrate(db, sharedMigrations(), { lockName: "pp_shared_migrate" }); break; }
      catch (e) { if (cfg.engine === "mysql" || attempt >= 40) throw e; await delay(10 + Math.random() * 40); }
    }
    // from here on every write is a short statement or transaction: wait briefly for another process's write instead of failing at once
    if (cfg.engine === "sqlite") await db.exec("PRAGMA busy_timeout = 2000");
  } catch (e) { await db.close().catch(() => undefined); throw e; }
  return observeDb(db, { store: "shared" }); // after migrating: the runner needs the engine's own class for its lock
}

let cached: { key: string; db: Promise<Db> } | null = null;
/** The process-wide handle, opened on first use. A failed open is not cached: the next call tries again. Rejects when not configured. */
export function sharedDb(env: NodeJS.ProcessEnv = process.env): Promise<Db> {
  const cfg = sharedConfig(env);
  if (!cfg) return Promise.reject(new Error("no shared store is configured (CIVIC_SHARED_DB or CIVIC_SHARED_DB_URL)"));
  const key = cfg.engine === "mysql" ? cfg.url : cfg.file;
  if (cached?.key !== key) {
    void closeSharedDb();
    const mine = { key, db: openSharedDb(cfg, env) };
    mine.db.catch(() => { if (cached === mine) cached = null; });
    cached = mine;
  }
  return cached.db;
}
export async function closeSharedDb(): Promise<void> {
  const c = cached;
  cached = null;
  if (c) await c.db.then((d) => d.close()).catch(() => undefined);
}
