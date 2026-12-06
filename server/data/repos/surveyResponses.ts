import { DbError, type Db } from "../types";

/**
 * Spent tokens, the encrypted response journal, the two response tables and the per-survey signing keys on the data layer (S-252). Survey
 * store only: no person id, token, signature or timestamp is ever a column here. "One credential, one response" is the primary key of
 * spent_token, and "one journal row, one response" is the delete that claims it, so both hold with several servers. Same SQL on SQLite and MySQL 8.4.
 */
export interface JournalRow { id: string; payload_enc: string }
export interface ResponseRow { id: string; survey_id: string; answers: string; age_band: string; gender: string; tier: string; quality: string; mandal: string }
export interface SigningKeyRow { n_b64: string; e_b64: string; bits: number; d_enc: string }

export class SurveyResponseStore {
  constructor(private db: Db) {}
  /** True for the first spend of this token, false for every later or simultaneous one. Run in the transaction that journals the answer. */
  async spend(surveyId: string, tokenHash: string): Promise<boolean> {
    try { await this.db.run("INSERT INTO spent_token (survey_id, token_hash) VALUES (?, ?)", [surveyId, tokenHash]); return true; }
    catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  async journal(id: string, payloadEnc: string): Promise<void> { await this.db.run("INSERT INTO response_journal (id, payload_enc) VALUES (?, ?)", [id, payloadEnc]); }
  /** Waiting journal rows in id order (ids are random, so this is not arrival order). */
  journalRows(): Promise<JournalRow[]> { return this.db.all<JournalRow>("SELECT id, payload_enc FROM response_journal ORDER BY id"); }
  /** Remove a journal row. False when another flush already took it: the caller must then not write the response. */
  async claim(id: string): Promise<boolean> { return (await this.db.run("DELETE FROM response_journal WHERE id = ?", [id])).changes === 1; }
  async insertResponse(r: ResponseRow, assisted: boolean): Promise<void> {
    const args = [r.id, r.survey_id, r.answers, r.age_band, r.gender, r.tier, r.quality, r.mandal];
    if (assisted) await this.db.run("INSERT INTO survey_response_assisted (id, survey_id, answers, age_band, gender, tier, quality, mandal, channel, platform_linkable) VALUES (?,?,?,?,?,?,?,?,'assisted',1)", args);
    else await this.db.run("INSERT INTO survey_response (id, survey_id, answers, age_band, gender, tier, quality, mandal) VALUES (?,?,?,?,?,?,?,?)", args);
  }
  async pending(): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM response_journal"))!.c); }
  async counts(surveyId: string): Promise<{ app: number; assisted: number }> {
    const c = async (t: "survey_response" | "survey_response_assisted") => Number((await this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${t} WHERE survey_id = ?`, [surveyId]))!.c);
    return { app: await c("survey_response"), assisted: await c("survey_response_assisted") };
  }

  async signingKey(surveyId: string, keyClass: string): Promise<SigningKeyRow | undefined> {
    const r = await this.db.get<SigningKeyRow>("SELECT n_b64, e_b64, bits, d_enc FROM survey_signing_key WHERE survey_id = ? AND key_class = ?", [surveyId, keyClass]);
    return r ? { ...r, bits: Number(r.bits) } : undefined;
  }
  /** Store a new key unless one exists already: the first writer wins, and every caller must read the stored key back. */
  async addSigningKey(surveyId: string, keyClass: string, k: SigningKeyRow): Promise<void> {
    await this.db.upsert("survey_signing_key", { survey_id: surveyId, key_class: keyClass, n_b64: k.n_b64, e_b64: k.e_b64, bits: k.bits, d_enc: k.d_enc }, ["survey_id", "key_class"], "none");
  }
}
