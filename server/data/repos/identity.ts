/** Small identity tables on the data layer (S-250): survey turnout marks and residence attestations. Same SQL on SQLite and MySQL. */
import type { Db } from "../types";

export class IdentityStore {
  constructor(private db: Db) {}

  /**
   * Account erasure: every "this person responded" row is kept (turnout counts stay right) but moved to a random reference that `newRef`
   * makes, one per row. Call inside the erasure transaction.
   */
  async unlinkResponses(personId: string, newRef: () => string): Promise<number> {
    const rows = await this.db.all<{ survey_id: string }>("SELECT survey_id FROM has_responded WHERE person_id = ?", [personId]);
    for (const r of rows) await this.db.run("UPDATE has_responded SET person_id = ? WHERE person_id = ? AND survey_id = ?", [newRef(), personId, r.survey_id]);
    return rows.length;
  }
  /** Account erasure: attestations about the person go; ones the person gave stay, without saying who gave them. */
  async eraseAttestations(personId: string): Promise<void> {
    await this.db.run("DELETE FROM attestations WHERE subject_id = ?", [personId]);
    await this.db.run("UPDATE attestations SET attestor_id = 'redacted' WHERE attestor_id = ?", [personId]);
  }
}
