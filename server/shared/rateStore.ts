/**
 * The shared counter store behind rate limits and session counters (S-264). One small interface, three places a counter can live:
 *
 *   memory  the default: counters in this process (what a single server has always done). Nothing is opened, nothing changes.
 *   mysql   the `rate_counter` table of the shared operations store (./db.ts, SQLite file or MySQL), so several servers share one count.
 *   redis   SEAM ONLY, waits on S-246 (Redis or MySQL). No Redis dependency is added; see REDIS SEAM below.
 *
 * Selected by CIVIC_RATE_STORE=memory|mysql|redis (unset = memory). Existing limits and windows are the CALLERS' and are not changed here: a
 * caller passes its own limit and window to `hit`. A window is a counter that starts at the first hit and is reset once the window has passed
 * (tumbling, anchored at the first event), so a store never admits more than `limit` hits inside one window, and a refused hit is not counted.
 * Keys are keyed hashes the caller computes (never a phone, address or person id).
 *
 * If the shared store cannot answer, `resilientRateStore` judges the hit by this server's own counters and logs, as the shared edge limiter does.
 *
 * REDIS SEAM (S-246): a RedisRateStore implements RateStore with one atomic script per hit, e.g.
 *   local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end;
 *   if c > tonumber(ARGV[1]) then redis.call('DECR', KEYS[1]); return {0, c - 1, redis.call('PTTL', KEYS[1])} end; return {1, c, redis.call('PTTL', KEYS[1])}
 * Expiry is native (no sweep). Register it in `rateStoreFor` below where the `redis` case throws, and add the client package in that story.
 */
import type { Db } from "../data";
import { getKeys } from "../civic/core";
import { log } from "../obs";
import { sharedConfigured, sharedDb } from "./db";

export interface RateHit {
  allowed: boolean;
  /** hits counted in the current window, this one included when it was allowed */
  count: number;
  /** epoch ms at which the window ends and the count starts again */
  resetAtMs: number;
  /** 0 when allowed; else whole seconds until the window ends (at least 1) */
  retryAfterSeconds: number;
}

export interface RateStore {
  readonly kind: "memory" | "mysql" | "redis";
  /** Counts one hit of `key` inside a window of `windowMs`; allowed while fewer than `limit` hits are counted. Atomic across callers of one store. */
  hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit>;
  /** Hits counted in the current window, without recording one. */
  peek(scope: string, key: string, now: number): Promise<number>;
  /** Forgets one key's counter (an owner proved control, a session ended). */
  reset(scope: string, key: string): Promise<void>;
  /** Removes counters whose window ended before `now`; returns how many. Stores with native expiry return 0. */
  sweep(now: number): Promise<number>;
}

/** The default: counters in this process. */
export class MemoryRateStore implements RateStore {
  readonly kind = "memory" as const;
  private rows = new Map<string, { start: number; cnt: number; end: number }>();
  private k = (scope: string, key: string): string => `${scope}\u0000${key}`;

  async hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit> {
    const id = this.k(scope, key);
    let r = this.rows.get(id);
    if (!r || now >= r.end) { r = { start: now, cnt: 0, end: now + windowMs }; this.rows.set(id, r); }
    const allowed = r.cnt < limit;
    if (allowed) r.cnt++;
    return { allowed, count: r.cnt, resetAtMs: r.end, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((r.end - now) / 1000)) };
  }
  async peek(scope: string, key: string, now: number): Promise<number> {
    const r = this.rows.get(this.k(scope, key));
    return r && now < r.end ? r.cnt : 0;
  }
  async reset(scope: string, key: string): Promise<void> { this.rows.delete(this.k(scope, key)); }
  async sweep(now: number): Promise<number> {
    let n = 0;
    for (const [id, r] of this.rows) if (now >= r.end) { this.rows.delete(id); n++; }
    return n;
  }
}

/** Counters in the shared store's `rate_counter` table (SQLite file or MySQL, the same SQL). */
export class DbRateStore implements RateStore {
  readonly kind = "mysql" as const;
  constructor(private open: () => Promise<Db>) {}

  async hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit> {
    const db = await this.open();
    for (;;) {
      // make sure the row exists in its own short statement (an insert inside the locking transaction could deadlock), then count under its lock
      await db.upsert("rate_counter", { key_hash: key, scope, win_start: now, cnt: 0, expires_at: now + windowMs }, ["key_hash"], "none");
      const done = await db.tx(async (t): Promise<RateHit | null> => {
        const row = await t.get<{ win_start: number; cnt: number }>(t.forUpdate("SELECT win_start, cnt FROM rate_counter WHERE key_hash = ?"), [key]);
        if (!row) return null; // swept between the two statements: create it again
        let start = Number(row.win_start), cnt = Number(row.cnt);
        if (now >= start + windowMs) { start = now; cnt = 0; } // the window has passed (a server whose clock is behind never reopens one)
        const allowed = cnt < limit;
        if (allowed) cnt++;
        await t.run("UPDATE rate_counter SET win_start = ?, cnt = ?, expires_at = ? WHERE key_hash = ?", [start, cnt, start + windowMs, key]);
        return { allowed, count: cnt, resetAtMs: start + windowMs, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((start + windowMs - now) / 1000)) };
      });
      if (done) return done;
    }
  }
  async peek(_scope: string, key: string, now: number): Promise<number> {
    const row = await (await this.open()).get<{ cnt: number }>("SELECT cnt FROM rate_counter WHERE key_hash = ? AND expires_at > ?", [key, now]);
    return row ? Number(row.cnt) : 0;
  }
  async reset(_scope: string, key: string): Promise<void> { await (await this.open()).run("DELETE FROM rate_counter WHERE key_hash = ?", [key]); }
  async sweep(now: number): Promise<number> { return Number((await (await this.open()).run("DELETE FROM rate_counter WHERE expires_at < ?", [now])).changes); }
}

const FAILURES_TO_PAUSE = 3, PAUSE_MS = 5000, LOG_EVERY_MS = 60_000, SWEEP_EVERY_MS = 60_000;
let fallbackCount = 0;
/** Hits judged by this server's own counters because the shared store did not answer (a /metrics counter). */
export const rateStoreFallbacks = (): number => fallbackCount;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("shared rate store timed out")), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e as Error); });
  });
}

/**
 * Wraps a shared store: a failing or slow store never fails the request, the hit is judged by the local counters instead (each server then
 * enforces the limit by itself) and logged; after repeated failures the store is left alone for a few seconds. Also sweeps expired rows now and
 * then from the hit path, so no timer is needed.
 */
export function resilientRateStore(primary: RateStore, local: RateStore = new MemoryRateStore(), timeoutMs = Number(process.env.CIVIC_SHARED_RATE_TIMEOUT_MS) || 1000): RateStore {
  let failures = 0, pausedUntil = 0, loggedAt = -LOG_EVERY_MS, sweptAt = 0;
  const guard = async <T>(use: (s: RateStore) => Promise<T>): Promise<T> => {
    if (Date.now() < pausedUntil) { fallbackCount++; return use(local); }
    try { const v = await within(use(primary), timeoutMs); failures = 0; return v; }
    catch (e) {
      fallbackCount++;
      if (++failures >= FAILURES_TO_PAUSE) pausedUntil = Date.now() + PAUSE_MS;
      if (Date.now() - loggedAt >= LOG_EVERY_MS) { loggedAt = Date.now(); log.error("shared rate store unavailable; counting per server", { store: primary.kind, message: e instanceof Error ? e.message : "unknown" }); }
      return use(local);
    }
  };
  return {
    kind: primary.kind,
    async hit(scope, key, limit, windowMs, now) {
      if (now - sweptAt >= SWEEP_EVERY_MS) { sweptAt = now; void guard((s) => s.sweep(now)).catch(() => undefined); }
      return guard((s) => s.hit(scope, key, limit, windowMs, now));
    },
    peek: (scope, key, now) => guard((s) => s.peek(scope, key, now)),
    reset: (scope, key) => guard((s) => s.reset(scope, key)),
    sweep: (now) => guard((s) => s.sweep(now)),
  };
}

export type RateStoreKind = "memory" | "mysql" | "redis";
export function rateStoreKind(env: NodeJS.ProcessEnv = process.env): RateStoreKind {
  const v = (env.CIVIC_RATE_STORE ?? "").trim().toLowerCase();
  return v === "mysql" || v === "redis" ? v : "memory"; // anything else, unset included, keeps today's behaviour
}

/** Builds the store the environment selects. `mysql` needs the shared operations store (CIVIC_SHARED_DB_URL or CIVIC_SHARED_DB); without one it logs and stays in memory. */
export function rateStoreFor(env: NodeJS.ProcessEnv = process.env, open?: () => Promise<Db>): RateStore {
  switch (rateStoreKind(env)) {
    case "mysql":
      if (!open && !sharedConfigured(env)) { log.error("CIVIC_RATE_STORE=mysql but no shared store is configured; counting per server"); break; }
      return resilientRateStore(new DbRateStore(open ?? (() => sharedDb(env))));
    case "redis":
      // SEAM (S-246): return resilientRateStore(new RedisRateStore(...)) here once Redis is chosen. Until then say so and keep today's behaviour.
      log.error("CIVIC_RATE_STORE=redis is not built yet (S-246); counting per server");
      break;
    default: break;
  }
  return new MemoryRateStore();
}

let current: RateStore | null = null;
/** The process-wide store, built from the environment on first use. */
export function rateStore(): RateStore { return (current ??= rateStoreFor()); }
export function setRateStoreForTests(s: RateStore | null): void { current = s; }

/** Counts one hit of a raw key (hashed here with the "rate" purpose key) in the process-wide store. Returns true while the limit holds. */
export async function counterAllow(scope: string, rawKey: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
  return (await rateStore().hit(scope, getKeys().hmac("rate-counter", `${scope}|${rawKey}`), limit, windowMs, now)).allowed;
}
