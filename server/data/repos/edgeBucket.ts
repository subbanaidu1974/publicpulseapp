import type { Db } from "../types";

/**
 * Token buckets of the public API limiter on the shared operations store (S-264), so several app servers enforce one limit. `key` is a keyed
 * hash the caller computes (never an address); `scope` names the limiter. The refill arithmetic is the in-memory limiter's. Times are the
 * caller's clock in epoch milliseconds; a server whose clock is behind never gets time back.
 */
export interface Take { ok: boolean; retryAfterSeconds: number }

export class EdgeBuckets {
  constructor(private db: Db) {}

  /** Takes one token if there is one. Of any number of servers asking at the same moment, each token is given once: the bucket's row is locked. */
  async take(scope: string, key: string, burst: number, perSecond: number, now: number): Promise<Take> {
    for (;;) {
      const done = await this.db.tx(async (t): Promise<Take | null> => {
        const row = await t.get<{ tokens: number; at_ms: number }>(t.forUpdate("SELECT tokens, at_ms FROM edge_bucket WHERE key_hash = ?"), [key]);
        if (!row) return null;
        const at = Number(row.at_ms);
        const tokens = Math.min(burst, Number(row.tokens) + (Math.max(0, now - at) / 1000) * perSecond);
        const ok = tokens >= 1;
        await t.run("UPDATE edge_bucket SET tokens = ?, at_ms = ? WHERE key_hash = ?", [ok ? tokens - 1 : tokens, Math.max(at, now), key]);
        return { ok, retryAfterSeconds: ok ? 0 : Math.max(1, Math.ceil((1 - tokens) / perSecond)) };
      });
      if (done) return done;
      // first request of this key: create a full bucket in its own short statement (an insert inside the locking transaction could deadlock), then take
      await this.db.upsert("edge_bucket", { key_hash: key, scope, tokens: burst, at_ms: now }, ["key_hash"], "none");
    }
  }

  /** Forgets buckets of one limiter idle since before `olderThan`; the caller passes a time old enough that they are full again. */
  async purge(scope: string, olderThan: number): Promise<number> {
    return Number((await this.db.run("DELETE FROM edge_bucket WHERE scope = ? AND at_ms < ?", [scope, olderThan])).changes);
  }
}
