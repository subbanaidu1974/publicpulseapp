import type { Db } from "../types";

/**
 * Job leases (S-266): one row per job name. A claim is ONE conditional UPDATE, so of any number of servers asking at the same moment exactly one
 * gets it, on SQLite and on MySQL, without holding a database lock while the job runs. A lease expires, so a dead owner is taken over.
 * `next_due_at` is set when a run finishes, so a server whose timer fires later in the same interval does not run the job a second time.
 * Times are the caller's clock (ISO text): servers sharing a store need synchronised clocks (NTP), well within the lease time.
 */
const iso = (ms: number) => new Date(ms).toISOString();
const NEVER_RUN = iso(0);

export interface LeaseRow { name: string; owner: string; expires_at: string; next_due_at: string; renewed_at: string }

export class LeaseStore {
  constructor(private db: Db) {}

  /** True when the lease is now held by `owner`: it was free or expired, and the job is due. */
  async claim(name: string, owner: string, ttlMs: number, now: number): Promise<boolean> {
    await this.db.upsert("job_lease", { name, owner: "", expires_at: NEVER_RUN, next_due_at: NEVER_RUN, renewed_at: NEVER_RUN }, ["name"], "none");
    const r = await this.db.run("UPDATE job_lease SET owner = ?, expires_at = ?, renewed_at = ? WHERE name = ? AND (owner = '' OR expires_at <= ?) AND next_due_at <= ?",
      [owner, iso(now + ttlMs), iso(now), name, iso(now), iso(now)]);
    return r.changes === 1;
  }
  /** Extends a lease still held by `owner`. False when someone else has taken it over. */
  async renew(name: string, owner: string, ttlMs: number, now: number): Promise<boolean> {
    return (await this.db.run("UPDATE job_lease SET expires_at = ?, renewed_at = ? WHERE name = ? AND owner = ?", [iso(now + ttlMs), iso(now), name, owner])).changes === 1;
  }
  /** Gives the lease up after a run and records when the job is next due. A lease someone else holds is left alone. */
  async release(name: string, owner: string, nextDueMs: number): Promise<void> {
    await this.db.run("UPDATE job_lease SET owner = '', expires_at = ?, next_due_at = ? WHERE name = ? AND owner = ?", [NEVER_RUN, iso(nextDueMs), name, owner]);
  }
  /** Removes a one-off claim (a row id), so the table does not grow with work that is finished. */
  async forget(name: string, owner: string): Promise<void> { await this.db.run("DELETE FROM job_lease WHERE name = ? AND owner = ?", [name, owner]); }
  async get(name: string): Promise<LeaseRow | undefined> { return this.db.get<LeaseRow>("SELECT * FROM job_lease WHERE name = ?", [name]); }
  async all(): Promise<LeaseRow[]> { return this.db.all<LeaseRow>("SELECT * FROM job_lease ORDER BY name"); }
}
