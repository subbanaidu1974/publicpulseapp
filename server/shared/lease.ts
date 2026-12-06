/**
 * Run periodic work on ONE server at a time (S-266). `runExclusive` is the call every background timer uses (the job scheduler, the issue
 * sweeper, the SMS retry loop, the news feed refresh; a future transcode queue should use it too):
 *   - no shared store configured: the work simply runs, as it always has;
 *   - otherwise it runs only while this process holds the lease of that name, and only when the interval since the last run has passed;
 *   - when the lease store cannot be reached the work is NOT run and LeaseUnavailable is thrown (running twice is worse than late).
 * While the work runs the lease is renewed. A synchronous job blocks the event loop and cannot be renewed, so the lease time
 * (CIVIC_LEASE_TTL_SECONDS, default 120) must be longer than the longest synchronous job.
 */
import crypto from "node:crypto";
import os from "node:os";
import { LeaseStore } from "../data/repos/lease";
import { sharedConfigured, sharedDb } from "./db";

export class LeaseUnavailable extends Error {
  constructor(cause: unknown) { super("lease store unavailable: " + String((cause as Error)?.message ?? cause)); this.name = "LeaseUnavailable"; }
}

/** Identifies this process in the lease table (machine, process, random part). */
export const LEASE_OWNER = `${os.hostname().slice(0, 100)}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
export const leaseTtlMs = (env: NodeJS.ProcessEnv = process.env): number => Math.max(1, Number(env.CIVIC_LEASE_TTL_SECONDS) || 120) * 1000;
/** A timer that fires a little early must still find the job due. */
const slack = (intervalMs: number) => Math.min(intervalMs * 0.1, 60_000);

const skips = new Map<string, number>();
/** How often this process stood back because another server held the lease or had already run the job (for /metrics). */
export const leaseSkips = (): ReadonlyMap<string, number> => skips;

export interface ExclusiveOptions {
  /** The job's period: after a run no server runs it again until (almost) this long has passed. 0 = only mutual exclusion. */
  intervalMs: number;
  now?: () => number;
  ttlMs?: number;
  /** One-off work (a row id): the lease row is removed afterwards. */
  once?: boolean;
  store?: () => Promise<LeaseStore>;
  owner?: string;
  onLost?: (name: string) => void;
}

const defaultStore = async () => new LeaseStore(await sharedDb());

/** Returns { ran: false } when this process must stand back. Errors thrown by `fn` pass through (the lease is still released). */
export async function runExclusive<T>(name: string, opts: ExclusiveOptions, fn: () => T | Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  if (!opts.store && !sharedConfigured()) return { ran: true, value: await fn() };
  const now = opts.now ?? Date.now, ttl = opts.ttlMs ?? leaseTtlMs(), owner = opts.owner ?? LEASE_OWNER;
  const started = now();
  let store: LeaseStore, got: boolean;
  try { store = await (opts.store ?? defaultStore)(); got = await store.claim(name, owner, ttl, started); }
  catch (e) { throw new LeaseUnavailable(e); }
  if (!got) { skips.set(name, (skips.get(name) ?? 0) + 1); return { ran: false }; }
  const beat = setInterval(() => {
    store.renew(name, owner, ttl, now()).then((ok) => { if (!ok) (opts.onLost ?? ((n) => console.error(`[lease] "${n}" was taken over while still running here`)))(name); })
      .catch((e) => console.error(`[lease] could not renew "${name}": ${(e as Error).message}`));
  }, Math.max(10, Math.floor(ttl / 3)));
  beat.unref?.();
  try { return { ran: true, value: await fn() }; }
  finally {
    clearInterval(beat);
    try { if (opts.once) await store.forget(name, owner); else await store.release(name, owner, started + opts.intervalMs - slack(opts.intervalMs)); }
    catch (e) { console.error(`[lease] could not release "${name}" (it will expire): ${(e as Error).message}`); }
  }
}
