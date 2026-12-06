import { DbError, type Db, type Param } from "../types";

/**
 * The Pulse Survey registry on the data layer (S-252): surveys with their questions and options, the immutable registered versions, panel
 * reviews, cancellations, the public change log, the equal-access creation quota and the published figures. Survey store only: creators
 * and reviewers are pseudonyms, never person ids. Same SQL on SQLite and MySQL 8.4.
 *
 * Rules the callers rely on:
 *  - every status change is an UPDATE that still names the status it expects, so two simultaneous requests cannot both succeed (the
 *    method returns false for the loser) and a status never goes through a read-then-write gap;
 *  - one review per (survey, wording, reviewer) is a unique key, so two clicks cannot count twice;
 *  - the quota of an organisation is counted under a row lock (`lockInTx` in surveys/db.ts), taken by the caller before `quotaUsed`.
 */
export interface SurveyDbRow {
  id: string; creator_pseudonym: string; creator_org_kind: string; creator_org_code: string | null; department: string | null;
  topic_class: string; election_choice: number; title_en: string; title_te: string | null; status: string;
  scope_state: string; scope_units: string; opens_at: string; closes_at: string; version: number; wording_hash: string;
  created_at: string; registered_at: string | null; approved_at: string | null; opened_at: string | null; closed_at: string | null; close_reason: string | null;
}
export interface QuestionDbRow { id: string; ord: number; kind: string; text_en: string; text_te: string | null; max_select: number | null }
export interface OptionDbRow { id: string; question_id: string; ord: number; label_en: string; label_te: string | null; prefer_not: number }
export interface NewQuestion { id: string; kind: string; text_en: string; text_te: string | null; max_select: number | null; options: { id: string; label_en: string; label_te: string | null; prefer_not: boolean }[] }
export interface PanelDbRow { version: number; wording_hash: string; decision: "approve" | "reject"; notes: string | null; at: string }
export interface LogDbRow { seq: number; survey_id: string; kind: string; at: string; detail: string }
export interface StoredFiguresRow { survey_id: string; topic_class: string; state: string; snapshot: string; method: string; sha256: string; method_sha256: string; code_version: string; published_at: string }
export interface PublicFilter { statuses: string[]; topic?: string; state?: string; like?: string; after?: [string, string] | null; limit: number }

const num = (r: SurveyDbRow | undefined): SurveyDbRow | undefined => (r ? { ...r, election_choice: Number(r.election_choice), version: Number(r.version) } : r);

export class SurveyRegistryStore {
  constructor(private db: Db) {}

  // ---- surveys ----
  async get(id: string): Promise<SurveyDbRow | undefined> { return num(await this.db.get<SurveyDbRow>("SELECT * FROM surveys WHERE id = ?", [id])); }
  /** Read the row and hold a lock on it until the transaction ends (MySQL; SQLite's write transaction is already exclusive). */
  async getLocked(id: string): Promise<SurveyDbRow | undefined> { return num(await this.db.get<SurveyDbRow>(this.db.forUpdate("SELECT * FROM surveys WHERE id = ?"), [id])); }
  async mine(pseudonym: string): Promise<SurveyDbRow[]> {
    return (await this.db.all<SurveyDbRow>("SELECT * FROM surveys WHERE creator_pseudonym = ? ORDER BY created_at DESC LIMIT 200", [pseudonym])).map((r) => num(r)!);
  }
  /** One page of the public list (registered surveys only), newest first, keyset-paged by (registered_at, id). */
  async publicPage(f: PublicFilter): Promise<SurveyDbRow[]> {
    const where = [`status IN (${f.statuses.map(() => "?").join(",")})`, "registered_at IS NOT NULL"];
    const args: Param[] = [...f.statuses];
    if (f.topic) { where.push("topic_class = ?"); args.push(f.topic); }
    if (f.state) { where.push("scope_state = ?"); args.push(f.state); }
    if (f.like) { where.push("(title_en LIKE ? ESCAPE '!' OR title_te LIKE ? ESCAPE '!')"); args.push(f.like, f.like); }
    if (f.after) { where.push("(registered_at < ? OR (registered_at = ? AND id < ?))"); args.push(f.after[0], f.after[0], f.after[1]); }
    const lim = Math.max(1, Math.min(500, Math.floor(f.limit)));
    return (await this.db.all<SurveyDbRow>(`SELECT * FROM surveys WHERE ${where.join(" AND ")} ORDER BY registered_at DESC, id DESC LIMIT ${lim}`, args)).map((r) => num(r)!);
  }
  async insertDraft(r: { id: string; pseudonym: string; org_kind: string; org_code: string | null; department: string | null; topic_class: string; election_choice: boolean; title_en: string; title_te: string | null; scope_state: string; scope_units: string; opens_at: string; closes_at: string; wording_hash: string; created_at: string }): Promise<void> {
    await this.db.run(`INSERT INTO surveys (id, creator_pseudonym, creator_org_kind, creator_org_code, department, topic_class, election_choice, title_en, title_te, status, scope_state, scope_units, opens_at, closes_at, version, wording_hash, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?, 'draft', ?,?,?,?,1,?,?)`,
    [r.id, r.pseudonym, r.org_kind, r.org_code, r.department, r.topic_class, r.election_choice ? 1 : 0, r.title_en, r.title_te, r.scope_state, r.scope_units, r.opens_at, r.closes_at, r.wording_hash, r.created_at]);
  }
  /** Replace every question and option of a DRAFT (the frozen-wording triggers refuse it for any other status). */
  async replaceQuestions(surveyId: string, qs: NewQuestion[]): Promise<void> {
    await this.db.run("DELETE FROM survey_options WHERE question_id IN (SELECT id FROM survey_questions WHERE survey_id = ?)", [surveyId]);
    await this.db.run("DELETE FROM survey_questions WHERE survey_id = ?", [surveyId]);
    await this.addQuestions(surveyId, qs);
  }
  async addQuestions(surveyId: string, qs: NewQuestion[]): Promise<void> {
    let i = 0;
    for (const q of qs) {
      i++;
      await this.db.run("INSERT INTO survey_questions (id, survey_id, ord, kind, text_en, text_te, max_select) VALUES (?,?,?,?,?,?,?)", [q.id, surveyId, i, q.kind, q.text_en, q.text_te, q.max_select]);
      let j = 0;
      for (const o of q.options) { j++; await this.db.run("INSERT INTO survey_options (id, question_id, ord, label_en, label_te, prefer_not) VALUES (?,?,?,?,?,?)", [o.id, q.id, j, o.label_en, o.label_te, o.prefer_not ? 1 : 0]); }
    }
  }
  async questions(surveyId: string): Promise<{ qs: QuestionDbRow[]; os: OptionDbRow[] }> {
    const qs = (await this.db.all<QuestionDbRow>("SELECT id, ord, kind, text_en, text_te, max_select FROM survey_questions WHERE survey_id = ? ORDER BY ord", [surveyId]))
      .map((q) => ({ ...q, ord: Number(q.ord), max_select: q.max_select === null ? null : Number(q.max_select) }));
    const os = (await this.db.all<OptionDbRow>("SELECT o.id, o.question_id, o.ord, o.label_en, o.label_te, o.prefer_not FROM survey_options o JOIN survey_questions q ON q.id = o.question_id WHERE q.survey_id = ? ORDER BY o.ord", [surveyId]))
      .map((o) => ({ ...o, ord: Number(o.ord), prefer_not: Number(o.prefer_not) }));
    return { qs, os };
  }
  async updateDraft(id: string, f: { topic_class: string; election_choice: boolean; title_en: string; title_te: string | null; scope_state: string; scope_units: string; opens_at: string; closes_at: string; wording_hash: string }): Promise<boolean> {
    return (await this.db.run("UPDATE surveys SET topic_class = ?, election_choice = ?, title_en = ?, title_te = ?, scope_state = ?, scope_units = ?, opens_at = ?, closes_at = ?, version = version + 1, wording_hash = ? WHERE id = ? AND status = 'draft'",
      [f.topic_class, f.election_choice ? 1 : 0, f.title_en, f.title_te, f.scope_state, f.scope_units, f.opens_at, f.closes_at, f.wording_hash, id])).changes === 1;
  }

  // ---- registered versions, panel, cancellation, log ----
  async versions(id: string): Promise<{ version: number; wording_hash: string; registered_at: string }[]> {
    return (await this.db.all<{ version: number; wording_hash: string; registered_at: string }>("SELECT version, wording_hash, registered_at FROM survey_versions WHERE survey_id = ? ORDER BY version", [id])).map((v) => ({ ...v, version: Number(v.version) }));
  }
  async version(id: string, n: number): Promise<{ version: number; wording_json: string; wording_hash: string; registered_at: string } | undefined> {
    const v = await this.db.get<{ version: number; wording_json: string; wording_hash: string; registered_at: string }>("SELECT version, wording_json, wording_hash, registered_at FROM survey_versions WHERE survey_id = ? AND version = ?", [id, n]);
    return v ? { ...v, version: Number(v.version) } : undefined;
  }
  async addVersion(id: string, version: number, wordingJson: string, hash: string, at: string): Promise<void> {
    // not upsert(): on MySQL even a no-op ON DUPLICATE KEY UPDATE fires the append-only UPDATE trigger of this table
    try { await this.db.run("INSERT INTO survey_versions (survey_id, version, wording_json, wording_hash, registered_at) VALUES (?,?,?,?,?)", [id, version, wordingJson, hash, at]); }
    catch (e) { if (!(e instanceof DbError && e.kind === "unique")) throw e; }
  }
  async panelRows(id: string): Promise<PanelDbRow[]> {
    return (await this.db.all<PanelDbRow>("SELECT version, wording_hash, decision, notes, at FROM panel_reviews WHERE survey_id = ? ORDER BY at, id", [id])).map((r) => ({ ...r, version: Number(r.version) }));
  }
  async hasReview(id: string, hash: string, reviewer: string): Promise<boolean> {
    return !!(await this.db.get("SELECT 1 AS x FROM panel_reviews WHERE survey_id = ? AND wording_hash = ? AND reviewer_pseudonym = ?", [id, hash, reviewer]));
  }
  /** False when this reviewer already reviewed this wording (the unique key), also when two requests race. */
  async addReview(r: { id: string; survey_id: string; version: number; wording_hash: string; reviewer: string; decision: string; notes: string | null; at: string }): Promise<boolean> {
    try {
      await this.db.run("INSERT INTO panel_reviews (id, survey_id, version, wording_hash, reviewer_pseudonym, decision, notes, at) VALUES (?,?,?,?,?,?,?,?)", [r.id, r.survey_id, r.version, r.wording_hash, r.reviewer, r.decision, r.notes, r.at]);
      return true;
    } catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  async approvals(id: string, hash: string): Promise<number> {
    return Number((await this.db.get<{ c: number }>("SELECT COUNT(DISTINCT reviewer_pseudonym) AS c FROM panel_reviews WHERE survey_id = ? AND wording_hash = ? AND decision = 'approve'", [id, hash]))!.c);
  }
  async cancellation(id: string): Promise<{ reason_code: string; reason_text: string; at: string } | undefined> {
    return this.db.get("SELECT reason_code, reason_text, at FROM cancellations WHERE survey_id = ?", [id]);
  }
  async addCancellation(id: string, code: string, text: string, actor: string, at: string, uuid: string): Promise<void> {
    await this.db.run("INSERT INTO cancellations (id, survey_id, reason_code, reason_text, actor_pseudonym, at) VALUES (?,?,?,?,?,?)", [uuid, id, code, text, actor, at]);
  }
  async appendLog(surveyId: string, kind: string, at: string, detail: string): Promise<void> {
    await this.db.run("INSERT INTO survey_registry_log (survey_id, kind, at, detail) VALUES (?,?,?,?)", [surveyId, kind, at, detail]);
  }
  async log(after: number, kind: string, limit: number): Promise<LogDbRow[]> {
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await this.db.all<LogDbRow>(`SELECT seq, survey_id, kind, at, detail FROM survey_registry_log WHERE seq > ? ${kind ? "AND kind = ?" : ""} ORDER BY seq LIMIT ${lim}`, kind ? [after, kind] : [after]);
    return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
  }

  // ---- status changes: each names the status it expects and returns false when the survey was no longer in it ----
  async submit(id: string, at: string): Promise<boolean> {
    return (await this.db.run("UPDATE surveys SET status = 'in_review', registered_at = COALESCE(registered_at, ?) WHERE id = ? AND status = 'draft'", [at, id])).changes === 1;
  }
  async returnToDraft(id: string): Promise<boolean> { return (await this.db.run("UPDATE surveys SET status = 'draft' WHERE id = ? AND status = 'in_review'", [id])).changes === 1; }
  async approve(id: string, at: string): Promise<boolean> { return (await this.db.run("UPDATE surveys SET status = 'approved', approved_at = ? WHERE id = ? AND status = 'in_review'", [at, id])).changes === 1; }
  async open(id: string, at: string): Promise<boolean> { return (await this.db.run("UPDATE surveys SET status = 'open', opened_at = ? WHERE id = ? AND status = 'approved'", [at, id])).changes === 1; }
  async close(id: string, from: string, at: string, reason: string): Promise<boolean> {
    return (await this.db.run("UPDATE surveys SET status = 'closed', closed_at = ?, close_reason = ? WHERE id = ? AND status = ?", [at, reason, id, from])).changes === 1;
  }
  async cancel(id: string, from: string, at: string, reason: string): Promise<boolean> {
    return (await this.db.run("UPDATE surveys SET status = 'cancelled', closed_at = ?, close_reason = ? WHERE id = ? AND status = ?", [at, reason, id, from])).changes === 1;
  }
  async due(now: string): Promise<{ id: string; status: string }[]> {
    return this.db.all("SELECT id, status FROM surveys WHERE status IN ('open','approved','in_review') AND closes_at <= ?", [now]);
  }

  // ---- equal-access creation quota ----
  /** Times (oldest first) of the creation events of one organisation key inside the window; `quotaClass` null counts every class. */
  async quotaEvents(kind: string, key: string, quotaClass: string | null, since: string): Promise<string[]> {
    const rows = quotaClass === null
      ? await this.db.all<{ at: string }>("SELECT at FROM survey_quota_events WHERE org_kind = ? AND quota_key = ? AND at > ? ORDER BY at ASC", [kind, key, since])
      : await this.db.all<{ at: string }>("SELECT at FROM survey_quota_events WHERE org_kind = ? AND quota_key = ? AND quota_class = ? AND at > ? ORDER BY at ASC", [kind, key, quotaClass, since]);
    return rows.map((r) => r.at);
  }
  /** Idempotent per survey: a survey returned to draft and resubmitted is not counted twice. */
  async consumeQuota(surveyId: string, kind: string, key: string, quotaClass: string, at: string): Promise<void> {
    await this.db.upsert("survey_quota_events", { survey_id: surveyId, org_kind: kind, quota_key: key, quota_class: quotaClass, at }, ["survey_id"], "none");
  }
  async hasConsumed(surveyId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM survey_quota_events WHERE survey_id = ?", [surveyId])); }

  // ---- published figures (one immutable row per survey) ----
  async figures(id: string): Promise<StoredFiguresRow | undefined> { return this.db.get<StoredFiguresRow>("SELECT * FROM survey_results WHERE survey_id = ?", [id]); }
  /** True when this call stored the snapshot; false when one existed already (it is never changed). */
  async storeFigures(r: StoredFiguresRow): Promise<boolean> {
    try {
      await this.db.run("INSERT INTO survey_results (survey_id, topic_class, state, snapshot, method, sha256, method_sha256, code_version, published_at) VALUES (?,?,?,?,?,?,?,?,?)",
        [r.survey_id, r.topic_class, r.state, r.snapshot, r.method, r.sha256, r.method_sha256, r.code_version, r.published_at]);
      return true;
    } catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  async figureSurveyIds(): Promise<string[]> { return (await this.db.all<{ id: string }>("SELECT id FROM surveys WHERE status IN ('open','closed') ORDER BY closes_at")).map((r) => r.id); }
  async figureTitle(id: string): Promise<{ title_en: string; title_te: string | null; closed_at: string | null; election_choice: number } | undefined> {
    const r = await this.db.get<{ title_en: string; title_te: string | null; closed_at: string | null; election_choice: number }>("SELECT title_en, title_te, closed_at, election_choice FROM surveys WHERE id = ?", [id]);
    return r ? { ...r, election_choice: Number(r.election_choice) } : undefined;
  }
  async optionLabels(id: string): Promise<{ id: string; label_en: string | null; label_te: string | null }[]> {
    return this.db.all("SELECT o.id, o.label_en, o.label_te FROM survey_options o JOIN survey_questions q ON q.id = o.question_id WHERE q.survey_id = ?", [id]);
  }
  async questionTexts(id: string): Promise<{ id: string; text_en: string | null; text_te: string | null }[]> {
    return this.db.all("SELECT id, text_en, text_te FROM survey_questions WHERE survey_id = ?", [id]);
  }
  async responseRows(table: "survey_response" | "survey_response_assisted", id: string): Promise<{ answers: string; age_band: string; gender: string; tier: string; quality: string; mandal: string }[]> {
    return this.db.all(`SELECT answers, age_band, gender, tier, quality, mandal FROM ${table} WHERE survey_id = ?`, [id]);
  }
  /** Surveys open now, with the question and option text a phone call reads aloud. */
  async openIds(): Promise<string[]> { return (await this.db.all<{ id: string }>("SELECT id FROM surveys WHERE status = 'open'")).map((r) => r.id); }
  async questionText(qid: string): Promise<{ text_en: string; text_te: string | null } | undefined> { return this.db.get("SELECT text_en, text_te FROM survey_questions WHERE id = ?", [qid]); }
  async optionLabelsOf(qid: string): Promise<{ id: string; label_en: string; label_te: string | null }[]> { return this.db.all("SELECT id, label_en, label_te FROM survey_options WHERE question_id = ? ORDER BY ord", [qid]); }
}
