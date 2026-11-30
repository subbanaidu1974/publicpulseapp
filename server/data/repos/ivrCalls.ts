import type { Db } from "../types";

/**
 * Persisted IVR call state on the data layer (S-251): one row per call, so an in-flight call survives a restart and a second instance sees it.
 * The phone number, the person id and the adults list arrive here already encrypted (the issues store holds no person ids); this repository only stores
 * and finds rows. Same SQL on SQLite and MySQL.
 */
export interface CallRow {
  call_id: string; phone_enc: string; state: string; category: string | null; reference_id: string | null; last_ref: string | null; adults_enc: string | null;
  person_enc: string | null; person_keys: string | null; needs_pin: number; verified: number; turns: number; created_at: number; expires_at: number; dialect: string | null;
}

export class IvrCalls {
  constructor(private db: Db) {}

  async row(callId: string): Promise<CallRow | undefined> {
    const r = await this.db.get<Record<string, unknown>>("SELECT * FROM ivr_call WHERE call_id = ?", [callId]);
    return r ? { ...(r as unknown as CallRow), needs_pin: Number(r.needs_pin), verified: Number(r.verified), turns: Number(r.turns), created_at: Number(r.created_at), expires_at: Number(r.expires_at) } : undefined;
  }
  /** Saves a call. A repeat for the same call id updates its state but never its phone, creation or expiry. */
  async save(r: CallRow): Promise<void> {
    await this.db.upsert("ivr_call", { ...r }, ["call_id"], ["state", "category", "reference_id", "last_ref", "adults_enc", "person_enc", "person_keys", "needs_pin", "verified", "turns", "dialect"]);
  }
  async delete(callId: string): Promise<void> { await this.db.run("DELETE FROM ivr_call WHERE call_id = ?", [callId]); }
  /** Removes calls that have expired by `nowMs`; returns how many. */
  async prune(nowMs: number): Promise<number> { return Number((await this.db.run("DELETE FROM ivr_call WHERE expires_at <= ?", [nowMs])).changes); }
}
