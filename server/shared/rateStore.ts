/**
 * The shared counter store behind rate limits and session counters (S-264). One small interface, three places a counter can live:
 *
 *   memory  the default: counters in this process (what a single server has always done). Nothing is opened, nothing changes.
 *   mysql   the `rate_counter` table of the shared operations store (./db.ts, SQLite file or MySQL), so several servers share one count.
 *   redis   SEAM ONLY, waits on S-246 (Redis or MySQL). No Redis dependency is added; see REDIS SEAM below.
 *
 * Selected by CIVIC_RATE_STORE=memory|mysql|redis (unset = memory). Existing limits and windows are the CALLERS' and are not changed here: a
 * caller passes its own limit and window to `hit`. The window SLIDES, exactly like the identity store's rate_events limiter (server/data/repos/rate.ts):
 * a hit is counted while its time is at least `now - windowMs`, a hit is allowed while fewer than `limit` are counted, and a refused hit is not counted.
 * So no stretch of `windowMs` ever holds more than `limit` allowed hits, with no burst at a window edge. Keys are keyed hashes the caller computes
 * (never a phone, address or person id).
 *
 * If the shared store cannot answer, `resilientRateStore` judges the hit by this server's own counters and logs, as the shared edge limiter does.
 * A caller that already has a counter of its own keeps it and asks this store IN ADDITION (the Brevo daily cap, ../civic/providers/mailbrevo.ts),
 * so an outage leaves that counter in force. The identity store's rate_events limiters (OTP, login, admin second factor) do not use this store:
 * they are in the identity database, which servers share, and they refuse the request when it cannot answer.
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
  /** epoch ms at which the oldest counted hit leaves the window, freeing one slot */
  resetAtMs: number;
  /** 0 when allowed; else whole seconds until a slot frees (at least 1) */
  retryAfterSeconds: number;
}

export interface RateStore {
  readonly kind: "memory" | "mysql" | "redis";
  /** Counts one hit of `key` against the hits of the last `windowMs`; allowed while fewer than `limit` are counted. Atomic across callers of one store. */
  hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit>;
  /** Hits counted in the last `windowMs`, without recording one. */
  peek(scope: string, key: string, windowMs: number, now: number): Promise<number>;
  /** Gives back one hit recorded at `at` (the action it was reserved for did not happen). Other hits stay; nothing is done if there is none. */
  release(scope: string, key: string, at: number): Promise<void>;
  /** Forgets one key's counter (an owner proved control, a session ended). */
  reset(scope: string, key: string): Promise<void>;
  /** Removes keys whose last counted hit has left its window before `now`; returns how many keys. Stores with native expiry return 0. */
  sweep(now: number): Promise<number>;
}

/** The default: counters in this process. Keeps the times of the counted hits per key (at most `limit` of them). */
export class MemoryRateStore implements RateStore {
  readonly kind = "memory" as const;
  private rows = new Map<string, { hits: number[]; windowMs: number }>();
  private k = (scope: string, key: string): string => `${scope}\u0000${key}`;

  async hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit> {
    const id = this.k(scope, key);
    const r = this.rows.get(id) ?? { hits: [], windowMs };
    r.windowMs = windowMs;
    r.hits = r.hits.filter((ts) => ts >= now - windowMs); // same edge as the table store: a hit counts while ts >= now - windowMs
    const allowed = r.hits.length < limit;
    if (allowed) r.hits.push(now);
    this.rows.set(id, r);
    const resetAtMs = Math.min(...r.hits, now) + windowMs + 1;
    return { allowed, count: r.hits.length, resetAtMs, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((resetAtMs - now) / 1000)) };
  }
  async peek(scope: string, key: string, windowMs: number, now: number): Promise<number> {
    return (this.rows.get(this.k(scope, key))?.hits ?? []).filter((ts) => ts >= now - windowMs).length;
  }
  async release(scope: string, key: string, at: number): Promise<void> {
    const hits = this.rows.get(this.k(scope, key))?.hits;
    const i = hits?.indexOf(at) ?? -1;
    if (i >= 0) hits!.splice(i, 1);
  }
  async reset(scope: string, key: string): Promise<void> { this.rows.delete(this.k(scope, key)); }
  async sweep(now: number): Promise<number> {
    let n = 0;
    for (const [id, r] of this.rows) if (!r.hits.some((ts) => ts >= now - r.windowMs)) { this.rows.delete(id); n++; }
    return n;
  }
}

/**
 * Counters in the shared store (SQLite file or MySQL, the same SQL). `rate_counter` holds one lock row per key; `rate_hit` holds one row per
 * allowed hit. A hit locks the key's row, counts the hits still in its window and records itself when there is room, so two servers can never
 * take the same last slot. Requests can reach the lock out of time order (two servers, a busy pool): a hit is therefore dropped only TWO windows
 * after it was made, so a request that arrives late still counts everything in its own window.
 */
export class DbRateStore implements RateStore {
  readonly kind = "mysql" as const;
  constructor(private open: () => Promise<Db>) {}

  async hit(scope: string, key: string, limit: number, windowMs: number, now: number): Promise<RateHit> {
    const db = await this.open();
    for (;;) {
      // make sure the lock row exists in its own short statement (an insert inside the locking transaction could deadlock), then count under its lock
      await db.upsert("rate_counter", { key_hash: key, scope, win_start: now, cnt: 0, expires_at: now + windowMs }, ["key_hash"], "none");
      const done = await db.tx(async (t): Promise<RateHit | null> => {
        const lock = await t.get<{ expires_at: number }>(t.forUpdate("SELECT expires_at FROM rate_counter WHERE key_hash = ?"), [key]);
        if (!lock) return null; // swept between the two statements: create it again
        await t.run("DELETE FROM rate_hit WHERE key_hash = ? AND ts < ?", [key, now - 2 * windowMs]);
        const agg = (await t.get<{ c: number; oldest: number | null }>(t.forUpdate("SELECT COUNT(*) AS c, MIN(ts) AS oldest FROM rate_hit WHERE key_hash = ? AND ts >= ?"), [key, now - windowMs]))!;
        let count = Number(agg.c);
        const oldest = agg.oldest === null || agg.oldest === undefined ? null : Number(agg.oldest);
        const allowed = count < limit;
        if (allowed) { await t.run("INSERT INTO rate_hit (key_hash, ts) VALUES (?, ?)", [key, now]); count++; }
        const expires = Math.max(Number(lock.expires_at), allowed ? now + windowMs : 0);
        await t.run("UPDATE rate_counter SET cnt = ?, expires_at = ? WHERE key_hash = ?", [count, expires, key]);
        const resetAtMs = Math.min(oldest ?? now, now) + windowMs + 1;
        return { allowed, count, resetAtMs, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((resetAtMs - now) / 1000)) };
      });
      if (done) return done;
    }
  }
  async peek(_scope: string, key: string, windowMs: number, now: number): Promise<number> {
    const row = await (await this.open()).get<{ c: number }>("SELECT COUNT(*) AS c FROM rate_hit WHERE key_hash = ? AND ts >= ?", [key, now - windowMs]);
    return row ? Number(row.c) : 0;
  }
  async release(_scope: string, key: string, at: number): Promise<void> {
    await (await this.open()).tx(async (t) => {
      await t.get(t.forUpdate("SELECT key_hash FROM rate_counter WHERE key_hash = ?"), [key]); // same lock as a hit
      const same = Number((await t.get<{ c: number }>(t.forUpdate("SELECT COUNT(*) AS c FROM rate_hit WHERE key_hash = ? AND ts = ?"), [key, at]))!.c);
      if (!same) return;
      // one row less, in SQL both engines accept (there is no portable DELETE ... LIMIT 1)
      await t.run("DELETE FROM rate_hit WHERE key_hash = ? AND ts = ?", [key, at]);
      for (let i = 1; i < same; i++) await t.run("INSERT INTO rate_hit (key_hash, ts) VALUES (?, ?)", [key, at]);
      await t.run("UPDATE rate_counter SET cnt = CASE WHEN cnt > 0 THEN cnt - 1 ELSE 0 END WHERE key_hash = ?", [key]);
    });
  }
  async reset(_scope: string, key: string): Promise<void> {
    await (await this.open()).tx(async (t) => {
      await t.get(t.forUpdate("SELECT key_hash FROM rate_counter WHERE key_hash = ?"), [key]); // wait for a hit in progress on this key
      await t.run("DELETE FROM rate_hit WHERE key_hash = ?", [key]);
      await t.run("DELETE FROM rate_counter WHERE key_hash = ?", [key]);
    });
  }
  async sweep(now: number): Promise<number> {
    const db = await this.open();
    let removed = 0;
    for (;;) {
      const keys = await db.all<{ key_hash: string }>("SELECT key_hash FROM rate_counter WHERE expires_at < ? LIMIT 200", [now]);
      let batch = 0;
      for (const { key_hash } of keys) {
        batch += await db.tx(async (t) => {
          const lock = await t.get<{ expires_at: number }>(t.forUpdate("SELECT expires_at FROM rate_counter WHERE key_hash = ?"), [key_hash]);
          if (!lock || Number(lock.expires_at) >= now) return 0; // a hit arrived meanwhile
          await t.run("DELETE FROM rate_hit WHERE key_hash = ?", [key_hash]);
          await t.run("DELETE FROM rate_counter WHERE key_hash = ?", [key_hash]);
          return 1;
        });
      }
      removed += batch;
      if (batch === 0 || keys.length < 200) return removed;
    }
  }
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
    peek: (scope, key, windowMs, now) => guard((s) => s.peek(scope, key, windowMs, now)),
    release: (scope, key, at) => guard((s) => s.release(scope, key, at)),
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
  return (await rateStore().hit(scope, getKeys().hmac("rate", `${scope}|${rawKey}`), limit, windowMs, now)).allowed;
}
