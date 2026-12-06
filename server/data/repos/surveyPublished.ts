import type { Db } from "../types";

/**
 * The list of published survey figures (S-250: the scoped dashboard lists them, nothing earlier). Read only; the table is append only
 * (triggers refuse UPDATE and DELETE). Same SQL on SQLite and MySQL 8.4.
 */
export interface PublishedResultRow { survey_id: string; topic_class: string; state: string; sha256: string; published_at: string }

export class SurveyPublished {
  constructor(private db: Db) {}
  /** Newest first. */
  list(limit = 200): Promise<PublishedResultRow[]> {
    return this.db.all<PublishedResultRow>(`SELECT survey_id, topic_class, state, sha256, published_at FROM survey_results ORDER BY published_at DESC LIMIT ${Math.max(0, Math.floor(limit))}`);
  }
}
