import { DbError, type Db } from "../types";

/**
 * The person-side "has responded" mark for the survey channels that stand in for the person (assisted, S-31) over the IDENTITY store handle.
 * One row per person and survey is the primary key, so `mark` is the single-shot gate: it answers true for the first caller and false for every
 * later or simultaneous one. The day is the only time kept (a day, never a time of day), as in the synchronous code. Holds no answer.
 */
export class TurnoutMarks {
  constructor(private db: Db) {}
  async mark(personId: string, surveyId: string, day: string): Promise<boolean> {
    try { await this.db.run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES (?,?,?)", [personId, surveyId, day]); return true; }
    catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  /** Give the shot back when the answer could not be recorded. */
  async unmark(personId: string, surveyId: string): Promise<void> { await this.db.run("DELETE FROM has_responded WHERE person_id = ? AND survey_id = ?", [personId, surveyId]); }
  async has(personId: string, surveyId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM has_responded WHERE person_id = ? AND survey_id = ?", [personId, surveyId])); }
}
