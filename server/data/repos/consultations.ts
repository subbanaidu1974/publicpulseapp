import type { Db } from "../types";

/**
 * Public consultations on the data layer (S-252). Survey store only. This file grows with the port; it starts with what erasure needs:
 * the ids a person's feedback keys are made from, and the removal of feedback rows by those keys. Same SQL on SQLite and MySQL 8.4.
 */
const CHUNK = 500;

export class ConsultationStore {
  constructor(private db: Db) {}
  async ids(): Promise<string[]> { return (await this.db.all<{ id: string }>("SELECT id FROM consultations")).map((r) => r.id); }
  /** Delete the feedback rows whose keyed pseudonym is in `keys` (a person's key per consultation). Returns how many went. */
  async eraseFeedback(keys: string[]): Promise<number> {
    let n = 0;
    for (let i = 0; i < keys.length; i += CHUNK) {
      const c = keys.slice(i, i + CHUNK);
      n += (await this.db.run(`DELETE FROM consultation_feedback WHERE person_key IN (${c.map(() => "?").join(",")})`, c)).changes;
    }
    return n;
  }
}
