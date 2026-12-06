/** Small identity tables on the data layer (S-250): survey turnout marks and residence attestations. Same SQL on SQLite and MySQL. */
import { DbError, type Db } from "../types";

export class IdentityStore {
  constructor(private db: Db) {}

  // ---- issue links: the identity store's only way back from the issues store (keyed link key, encrypted object reference) ----
  /** Records a link once; a second record of the same person and object changes nothing. */
  async addIssueLink(l: { person_id: string; link_key: string; kind: string; ref_enc: string; village_lgd: string | null; ts: string }): Promise<void> {
    await this.db.upsert("issue_links", { ...l }, ["person_id", "link_key"], "none");
  }
  /** The encrypted references of a person's links, of one kind when given. */
  async issueLinkRefs(personId: string, kind?: string): Promise<string[]> {
    const rows = await this.db.all<{ ref_enc: string }>(`SELECT ref_enc FROM issue_links WHERE person_id = ?${kind ? " AND kind = ?" : ""}`, kind ? [personId, kind] : [personId]);
    return rows.map((r) => r.ref_enc);
  }
  /** Distinct people who reported an issue in a village, in random order. */
  async villageReporters(villageLgd: string, limit: number): Promise<string[]> {
    const random = this.db.engine === "mysql" ? "RAND()" : "RANDOM()";
    const rows = await this.db.all<{ person_id: string }>(`SELECT person_id FROM issue_links WHERE kind = 'issue' AND village_lgd = ? GROUP BY person_id ORDER BY ${random} LIMIT ${Math.max(0, Math.floor(limit) || 0)}`, [villageLgd]);
    return rows.map((r) => r.person_id);
  }

  // ---- residence attestations (T2) ----
  async attestationsGivenSince(attestorId: string, sinceIso: string): Promise<number> {
    return Number((await this.db.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM attestations WHERE attestor_id = ? AND ts >= ?", [attestorId, sinceIso]))!.c);
  }
  /** Who already attested this person, with each attestor's phone hash and organisation (for the independence rule). */
  attestorsOf(subjectId: string): Promise<{ aid: string; ph: string | null; org: string | null }[]> {
    return this.db.all("SELECT a.attestor_id AS aid, p.phone_hash AS ph, p.org AS org FROM attestations a LEFT JOIN persons p ON p.id = a.attestor_id WHERE a.subject_id = ?", [subjectId]);
  }
  /** The volunteer who enrolled the person (activated or imported enrolments), with that volunteer's organisation. */
  enrolledBy(subjectId: string): Promise<{ vid: string; org: string | null } | undefined> {
    return this.db.get("SELECT e.volunteer_id AS vid, v.org AS org FROM enrolments e LEFT JOIN persons v ON v.id = e.volunteer_id WHERE e.person_id = ? AND e.status IN ('activated','legacy') ORDER BY e.created_at DESC LIMIT 1", [subjectId]);
  }
  async addAttestation(id: string, subjectId: string, attestorId: string, atIso: string): Promise<void> {
    await this.db.run("INSERT INTO attestations (id, subject_id, attestor_id, ts) VALUES (?,?,?,?)", [id, subjectId, attestorId, atIso]);
  }
  /** Earlier confirmations of a residence stop applying (the person declared another one). */
  async dropAttestationsAbout(subjectId: string): Promise<void> { await this.db.run("DELETE FROM attestations WHERE subject_id = ?", [subjectId]); }

  // ---- survey turnout marks (one row per person and survey, no answer content) ----
  async addResponded(personId: string, surveyId: string, atIso: string): Promise<void> {
    try { await this.db.run("INSERT INTO has_responded (person_id, survey_id, ts) VALUES (?,?,?)", [personId, surveyId, atIso]); }
    catch (e) { if (!(e instanceof DbError && e.kind === "unique")) throw e; } // already marked: the first time stands
  }
  async responded(personId: string, surveyId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM has_responded WHERE person_id = ? AND survey_id = ?", [personId, surveyId])); }
  /** Retention runs from this date for the survey's respondents. */
  async setSurveyClosed(surveyId: string, atIso: string): Promise<void> { await this.db.upsert("survey_closures", { survey_id: surveyId, closed_at: atIso }, ["survey_id"], ["closed_at"]); }

  /**
   * Account erasure: every "this person responded" row is kept (turnout counts stay right) but moved to a random reference that `newRef`
   * makes, one per row. Call inside the erasure transaction.
   */
  async unlinkResponses(personId: string, newRef: () => string): Promise<number> {
    const rows = await this.db.all<{ survey_id: string }>("SELECT survey_id FROM has_responded WHERE person_id = ?", [personId]);
    for (const r of rows) await this.db.run("UPDATE has_responded SET person_id = ? WHERE person_id = ? AND survey_id = ?", [newRef(), personId, r.survey_id]);
    return rows.length;
  }
  /** Account erasure: the encrypted way back from the person to their issues. */
  async eraseIssueLinks(personId: string): Promise<void> { await this.db.run("DELETE FROM issue_links WHERE person_id = ?", [personId]); }
  /** Account erasure: the survey credential retry answers kept for the person. */
  async eraseCredentialIdem(personId: string): Promise<void> { await this.db.run("DELETE FROM cred_idem WHERE person_id = ?", [personId]); }
  /** Account erasure: attestations about the person go; ones the person gave stay, without saying who gave them. */
  async eraseAttestations(personId: string): Promise<void> {
    await this.db.run("DELETE FROM attestations WHERE subject_id = ?", [personId]);
    await this.db.run("UPDATE attestations SET attestor_id = 'redacted' WHERE attestor_id = ?", [personId]);
  }
}
