import type { Db } from "../types";

/**
 * The persisted rate limiter (events per keyed hash in a sliding window) on the data layer. Same SQL on SQLite and MySQL.
 * `keyHash` is already a keyed hash (the caller computes it), so no phone, address or person id is stored here.
 * `allow` is one transaction that locks the key's rows while it counts, so two requests at the same moment cannot both take the last slot.
 */
const num = (v: unknown): number => Number(v);

export class RateStore {
  constructor(private db: Db) {}

  /** True (and the event is recorded) when fewer than `limit` events of this key are inside the window; false otherwise. */
  allow(keyHash: string, limit: number, windowMs: number, now: number): Promise<boolean> {
    return this.db.tx(async (t) => {
      await t.run("DELETE FROM rate_events WHERE `key` = ? AND ts < ?", [keyHash, now - windowMs]);
      const c = num((await t.get<{ c: number }>(t.forUpdate("SELECT COUNT(*) AS c FROM rate_events WHERE `key` = ?"), [keyHash]))!.c);
      if (c >= limit) return false;
      await t.run("INSERT INTO rate_events (`key`, ts) VALUES (?, ?)", [keyHash, now]);
      return true;
    });
  }
  /** Events inside the window, without recording one. */
  async count(keyHash: string, windowMs: number, now: number): Promise<number> {
    return num((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM rate_events WHERE `key` = ? AND ts >= ?", [keyHash, now - windowMs]))!.c);
  }
  /** Forgets every event of the key (the owner proved control of the number). */
  /** Retention: removes events older than the cut-off (epoch ms); returns how many. */
  async purgeBefore(cutoffMs: number): Promise<number> { return num((await this.db.run("DELETE FROM rate_events WHERE ts < ?", [cutoffMs])).changes); }
  async reset(keyHash: string): Promise<void> { await this.db.run("DELETE FROM rate_events WHERE `key` = ?", [keyHash]); }
}
