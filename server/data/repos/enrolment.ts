/** Volunteer enrolment and its re-check tasks (S-136, S-159) on the data layer (S-250). Same SQL on SQLite and MySQL. */
import type { Db } from "../types";

export class EnrolmentStore {
  constructor(private db: Db) {}

  /** Account erasure: the re-check tasks of the person's enrolments go. */
  async eraseRechecksOf(personId: string): Promise<void> {
    await this.db.run("DELETE FROM enrolment_rechecks WHERE enrolment_id IN (SELECT id FROM enrolments WHERE person_id = ?)", [personId]);
  }
}
