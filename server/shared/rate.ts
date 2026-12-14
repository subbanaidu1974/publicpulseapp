/**
 * The shared half of the public API rate limiter (S-264). Each server keeps its in-memory bucket as before; when a shared store is configured
 * (./db.ts) a request the local bucket admits must also get a token from the shared bucket, so several servers enforce ONE limit with the same
 * burst and refill values. A client the local bucket already refuses never reaches the store.
 *
 * Addresses are stored only as a keyed hash (purpose "edge-rate"). If the store cannot answer in time the request is judged by the local
 * bucket alone (each server then enforces the limit by itself) and the failure is logged; after repeated failures the store is left alone for a
 * few seconds.
 */
import type { Db } from "../data";
import { EdgeBuckets, type Take } from "../data/repos/edgeBucket";
import { getKeys } from "../civic/core";
import { log } from "../obs";
import { sharedDb } from "./db";

export type SharedTake = (address: string, now: number) => Promise<Take | null>;

export interface SharedBucketOptions {
  /** names the limiter: limiters with different names never share tokens */
  name: string;
  burst: number;
  perSecond: number;
  db?: () => Promise<Db>;
  timeoutMs?: number;
}

const FAILURES_TO_PAUSE = 3, PAUSE_MS = 5000, LOG_EVERY_MS = 60_000, PURGE_EVERY_MS = 60_000;
let fallbacks = 0;
/** Requests judged by the local bucket alone because the shared store did not answer (a /metrics counter). */
export const sharedRateFallbacks = (): number => fallbacks;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("shared rate store timed out")), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e as Error); });
  });
}

export function sharedBuckets(o: SharedBucketOptions): SharedTake {
  const open = o.db ?? (() => sharedDb());
  const timeoutMs = o.timeoutMs ?? (Number(process.env.CIVIC_SHARED_RATE_TIMEOUT_MS) || 1000);
  // idle long enough to be full again, and never shorter than the in-memory limiter keeps a bucket
  const forgetAfterMs = Math.max(120_000, Math.ceil((o.burst / o.perSecond) * 1000));
  let failures = 0, pausedUntil = 0, loggedAt = -LOG_EVERY_MS, purgedAt = 0;
  // One address flooding one server must not queue its requests on the bucket's row lock until they time out (the server would then limit by
  // itself and the address would get each server's full share). So one lookup per address runs at a time, and after a refusal the address is
  // refused here, without asking, until a token can be back. A store that is slow but answers must not build an endless backlog either: at most
  // `burst` requests of one address wait for it, and one that has waited longer than the store's time limit is refused, not judged locally.
  const held = new Map<string, { until: number; retryAfterSeconds: number }>(), queue = new Map<string, { tail: Promise<Take | null>; size: number }>();
  const maxWaiting = Math.max(1, Math.floor(o.burst));
  const overloaded = (): Take => ({ ok: false, retryAfterSeconds: 1 });
  const refused = (address: string, now: number): Take | null => {
    const h = held.get(address);
    return h && now < h.until ? { ok: false, retryAfterSeconds: h.retryAfterSeconds } : null;
  };
  const ask = async (address: string, now: number): Promise<Take | null> => {
    const known = refused(address, now);
    if (known) return known;
    if (Date.now() < pausedUntil) { fallbacks++; return null; }
    try {
      const key = getKeys().hmac("edge-rate", `${o.name}|${address}`);
      const take = await within(open().then(async (db) => {
        const buckets = new EdgeBuckets(db);
        if (now - purgedAt >= PURGE_EVERY_MS) {
          purgedAt = now;
          for (const [a, h] of held) if (now >= h.until) held.delete(a);
          await buckets.purge(o.name, now - forgetAfterMs);
        }
        return buckets.take(o.name, key, o.burst, o.perSecond, now);
      }), timeoutMs);
      failures = 0;
      if (!take.ok) held.set(address, { until: now + Math.min(1000 / o.perSecond, take.retryAfterSeconds * 1000), retryAfterSeconds: take.retryAfterSeconds });
      return take;
    } catch (e) {
      fallbacks++;
      if (++failures >= FAILURES_TO_PAUSE) pausedUntil = Date.now() + PAUSE_MS;
      if (Date.now() - loggedAt >= LOG_EVERY_MS) {
        loggedAt = Date.now();
        log.error("shared rate store unavailable; limiting per server", { limiter: o.name, message: e instanceof Error ? e.message : "unknown" });
      }
      return null;
    }
  };
  return (address, now) => {
    const known = refused(address, now);
    if (known) return Promise.resolve(known);
    const q = queue.get(address) ?? { tail: Promise.resolve(null), size: 0 };
    if (q.size >= maxWaiting) return Promise.resolve(overloaded());
    const since = Date.now();
    const mine = q.tail.then(() => refused(address, now) ?? (Date.now() - since > timeoutMs ? overloaded() : ask(address, now)));
    q.tail = mine;
    q.size++;
    queue.set(address, q);
    void mine.then(() => { if (--q.size === 0) queue.delete(address); });
    return mine;
  };
}
