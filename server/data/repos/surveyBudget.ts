import type { Db } from "../types";

/**
 * The per-day query budget counters of published survey figures on the data layer (S-252). A count is taken only by an UPDATE that still
 * finds the counter under its limit, so simultaneous requests (on one server or several) cannot pass a limit. Same SQL on SQLite and MySQL 8.4.
 */
export class SurveyBudgetStore {
  constructor(private db: Db) {}
  /** Add one to a counter if it is below `limit`; returns the new value, or null when the limit is already reached. Run inside a transaction. */
  async take(day: string, surveyId: string, bucket: string, limit: number): Promise<number | null> {
    await this.db.upsert("survey_query_budget", { day, survey_id: surveyId, bucket, n: 0 }, ["day", "survey_id", "bucket"], "none");
    const r = await this.db.run("UPDATE survey_query_budget SET n = n + 1 WHERE day = ? AND survey_id = ? AND bucket = ? AND n < ?", [day, surveyId, bucket, limit]);
    return r.changes === 1 ? this.used(day, surveyId, bucket) : null;
  }
  async used(day: string, surveyId: string, bucket: string): Promise<number> {
    return Number((await this.db.get<{ n: number }>("SELECT n FROM survey_query_budget WHERE day = ? AND survey_id = ? AND bucket = ?", [day, surveyId, bucket]))?.n ?? 0);
  }
  async dropBefore(day: string): Promise<number> { return (await this.db.run("DELETE FROM survey_query_budget WHERE day < ?", [day])).changes; }
}
