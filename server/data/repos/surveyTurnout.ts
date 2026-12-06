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

/**
 * The credential retry window over the IDENTITY store handle (S-252): the blind signature of a request is kept encrypted for a few minutes so
 * a client that lost the HTTP answer can repeat the SAME request and get the SAME signature, never a second credential. Rows hold hashes and an
 * encrypted signature, no answer; they go when the window ends or when the person's account is erased.
 */
export interface IdemRow { blinded_hash: string; sig_enc: string }
export class CredentialIdemStore {
  constructor(private db: Db) {}
  /** `lock` re-reads under a row lock, which (on MySQL) sees a row another request committed after this transaction took its snapshot. */
  async find(personId: string, surveyId: string, nonceHash: string, lock = false): Promise<IdemRow | undefined> {
    const sql = "SELECT blinded_hash, sig_enc FROM cred_idem WHERE person_id = ? AND survey_id = ? AND nonce_hash = ?";
    return this.db.get<IdemRow>(lock ? this.db.forUpdate(sql) : sql, [personId, surveyId, nonceHash]);
  }
  async add(personId: string, surveyId: string, nonceHash: string, blindedHash: string, sigEnc: string, createdMs: number): Promise<void> {
    await this.db.run("INSERT INTO cred_idem (person_id, survey_id, nonce_hash, blinded_hash, sig_enc, created_ms) VALUES (?,?,?,?,?,?)", [personId, surveyId, nonceHash, blindedHash, sigEnc, createdMs]);
  }
  async purge(beforeMs: number): Promise<number> { return (await this.db.run("DELETE FROM cred_idem WHERE created_ms <= ?", [beforeMs])).changes; }
  async erasePerson(personId: string): Promise<void> { await this.db.run("DELETE FROM cred_idem WHERE person_id = ?", [personId]); }
}

