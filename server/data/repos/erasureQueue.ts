import type { Db } from "../types";

/** Read-only view of the identity store's erasure outbox, so each pending row can be claimed by one server before it is worked (S-266). */
export class ErasureQueue {
  constructor(private db: Db) {}
  /** Ids of pending erasures created at or before `beforeIso`, oldest first. */
  async dueIds(beforeIso: string, limit = 200): Promise<string[]> {
    return (await this.db.all<{ id: string }>("SELECT id FROM erasure_outbox WHERE created_at <= ? ORDER BY created_at LIMIT " + Math.max(1, Math.floor(limit)), [beforeIso])).map((r) => r.id);
  }
}
