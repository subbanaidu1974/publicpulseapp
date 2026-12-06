import type { Db } from "../types";
import { RateStore } from "./rate";

/**
 * Sign-in lockout state (S-59) on the data layer: one row per (person, source) holding the wrong-PIN streak, the lock and the time of the last good
 * sign-in. Same SQL on SQLite and MySQL. `sourceKey` is already a keyed hash (the caller computes it), so no address or device is stored here.
 */
export interface PinFailRow { failed: number; locked_until: string | null; ok_at: string | null }

export interface PinAttempt {
  personId: string; sourceKey: string; good: boolean; now: number;
  /** Keyed rate key, window and size of the per-person ceiling on wrong PINs. */
  ceilingKey: string; ceilingWindowMs: number; ceiling: number;
  lockoutAfter: number; lockoutMs: number;
}
export interface PinOutcome { result: "ok" | "wrong" | "locked" | "just_locked" | "limited"; failed: number }

/**
 * Records one verified PIN attempt as ONE transaction: the (person, source) row is locked, then the lock, the ceiling, the streak and the
 * ceiling event are read and written together. Attempts verified at the same moment are therefore counted one after another: exactly one of
 * them sets the lock, and every attempt settled after it is answered "locked", a correct PIN included. The caller verifies the PIN first
 * (hashing is not done inside a transaction).
 */
export function settlePinAttempt(db: Db, a: PinAttempt): Promise<PinOutcome> {
  return db.tx(async (t): Promise<PinOutcome> => {
    const pins = new PinFailureStore(t), rates = new RateStore(t), atIso = new Date(a.now).toISOString();
    const row = await pins.lockRow(a.personId, a.sourceKey, atIso);
    if (row.locked_until && new Date(row.locked_until).getTime() > a.now) return { result: "locked", failed: row.failed };
    if (!row.ok_at && (await rates.count(a.ceilingKey, a.ceilingWindowMs, a.now)) >= a.ceiling) return { result: "limited", failed: row.failed };
    if (a.good) { await pins.success(a.personId, a.sourceKey, atIso); return { result: "ok", failed: 0 }; }
    await rates.allow(a.ceilingKey, Number.MAX_SAFE_INTEGER, a.ceilingWindowMs, a.now); // record the wrong attempt
    const failed = (row.locked_until ? 0 : row.failed) + 1; // an expired lock starts a fresh streak
    const lock = failed >= a.lockoutAfter ? new Date(a.now + a.lockoutMs).toISOString() : null;
    await pins.failure(a.personId, a.sourceKey, failed, lock, atIso);
    return { result: lock ? "just_locked" : "wrong", failed };
  });
}

export class PinFailureStore {
  constructor(private db: Db) {}

  async row(personId: string, sourceKey: string): Promise<PinFailRow | undefined> {
    const r = await this.db.get<PinFailRow>("SELECT failed, locked_until, ok_at FROM pin_failures WHERE person_id = ? AND source_key = ?", [personId, sourceKey]);
    return r && { ...r, failed: Number(r.failed) };
  }
  /** The row of a source, created empty if missing, locked until the surrounding transaction ends. */
  async lockRow(personId: string, sourceKey: string, atIso: string): Promise<PinFailRow> {
    await this.db.upsert("pin_failures", { person_id: personId, source_key: sourceKey, failed: 0, locked_until: null, ok_at: null, updated_at: atIso }, ["person_id", "source_key"], "none");
    const r = (await this.db.get<PinFailRow>(this.db.forUpdate("SELECT failed, locked_until, ok_at FROM pin_failures WHERE person_id = ? AND source_key = ?"), [personId, sourceKey]))!;
    return { ...r, failed: Number(r.failed) };
  }
  /** A good PIN: the streak and any lock clear, and the source is remembered as one that has signed in. */
  async success(personId: string, sourceKey: string, atIso: string): Promise<void> {
    await this.db.upsert("pin_failures", { person_id: personId, source_key: sourceKey, failed: 0, locked_until: null, ok_at: atIso, updated_at: atIso }, ["person_id", "source_key"], ["failed", "locked_until", "ok_at", "updated_at"]);
  }
  /** A wrong PIN: the new streak and the lock (when it was reached). The time of an earlier good sign-in is left as it was. */
  async failure(personId: string, sourceKey: string, failed: number, lockedUntil: string | null, atIso: string): Promise<void> {
    await this.db.upsert("pin_failures", { person_id: personId, source_key: sourceKey, failed, locked_until: lockedUntil, ok_at: null, updated_at: atIso }, ["person_id", "source_key"], ["failed", "locked_until", "updated_at"]);
  }
  /** Is any source locked out of this person's sign-in right now? */
  async lockedAnywhere(personId: string, nowIso: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM pin_failures WHERE person_id = ? AND locked_until > ?", [personId, nowIso])); }
  /** Has this source ever signed in successfully as one of these people? */
  async knownSource(sourceKey: string, personIds: string[]): Promise<boolean> {
    if (personIds.length === 0) return false;
    return !!(await this.db.get(`SELECT 1 AS x FROM pin_failures WHERE source_key = ? AND ok_at IS NOT NULL AND person_id IN (${personIds.map(() => "?").join(",")})`, [sourceKey, ...personIds]));
  }
  /** Retention: removes source rows not touched since the cut-off; returns how many. */
  async purgeBefore(cutoffIso: string): Promise<number> { return Number((await this.db.run("DELETE FROM pin_failures WHERE updated_at < ?", [cutoffIso])).changes); }
  async clearPerson(personId: string): Promise<void> { await this.db.run("DELETE FROM pin_failures WHERE person_id = ?", [personId]); }
}
