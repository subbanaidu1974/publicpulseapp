import { DbError, type Db, type Param } from "../types";

/**
 * Public consultations on the data layer (S-252): the registry with its versions, corrections, panel and audio reviews and public log, the
 * pseudonymous feedback, the analyst records and the closing report. Survey store only: creators, reviewers and authors of feedback are
 * pseudonyms, never person ids. Same SQL on SQLite and MySQL 8.4.
 *
 * Rules the callers rely on:
 *  - a change of one consultation starts its transaction with `lock(id)` and decides from the row it returns, so two simultaneous requests
 *    (or two servers) are handled one after the other;
 *  - one feedback row per (consultation, clause, person key), one panel review per (consultation, content, reviewer), one audio review per
 *    recording and one closing report per consultation are unique keys, so a second writer cannot add a row even without the lock;
 *  - "insert if absent" is a plain INSERT that reports a duplicate as `false`. An upsert would not do: on MySQL its duplicate branch is an
 *    UPDATE, which the append-only triggers refuse.
 */
const CHUNK = 500;

export interface ConsultationDbRow {
  id: string; creator_pseudonym: string; department: string; title_en: string; title_te: string | null; bill_ref: string; source_url: string;
  status: "draft" | "in_review" | "approved" | "open" | "closed" | "completed"; scope_state: string; scope_units: string; opens_at: string; closes_at: string;
  version: number; content_hash: string; draft_json: string; created_at: string; registered_at: string | null; approved_at: string | null; published_at: string | null;
  closed_at: string | null; completed_at: string | null; close_reason: string | null;
}
export interface NewDraft {
  id: string; creator_pseudonym: string; department: string; title_en: string; title_te: string | null; bill_ref: string; source_url: string;
  scope_state: string; scope_units: string; opens_at: string; closes_at: string; content_hash: string; draft_json: string; created_at: string;
}
export type DraftEdit = Pick<NewDraft, "title_en" | "title_te" | "bill_ref" | "source_url" | "scope_state" | "scope_units" | "opens_at" | "closes_at" | "content_hash" | "draft_json">;
export interface ListFilter { status?: string; department?: string; state?: string; q?: string; cursor?: [string, string] | null }
export interface VersionRow { version: number; content_json: string; content_hash: string; note_en: string | null; note_te: string | null; created_at: string }
export interface CorrectionRow {
  id: string; from_version: number; to_version: number; content_json: string; content_hash: string; reason_en: string; reason_te: string | null;
  status: "pending" | "applied" | "rejected"; created_at: string; decided_at: string | null;
}
export interface NewCorrection {
  id: string; consultation_id: string; from_version: number; to_version: number; content_json: string; content_hash: string; reason_en: string; reason_te: string | null; creator_pseudonym: string; created_at: string;
}
export interface PanelRow { version: number; content_hash: string; decision: "approve" | "reject"; notes: string | null; at: string }
export interface AudioFileRow { id: string; consultation_id: string; clause_n: number; group_key: string; file_id: string; mime: string; bytes: number; sha256: string; path: string; uploader_pseudonym: string; uploaded_at: string; media_id?: string | null }
export interface FeedbackWrite {
  id: string; consultation_id: string; clause_n: number; person_key: string; stance: string; comment: string | null; public_ok: number; mod_verdict: string; mod_reasons: string;
  mandal: string | null; tier: string; quality: string; net_key: string; at: string;
}
export interface OwnFeedbackRow { clause_n: number; stance: string; comment: string | null; public_ok: number; mod_verdict: string; created_at: string; updated_at: string; edits: number }
export interface PublicCommentRow { id: string; clause_n: number; stance: string; comment: string; mandal: string | null; updated_at: string }
export interface HeldCommentRow { id: string; clause_n: number; stance: string; comment: string; mod_reasons: string; public_ok: number; created_at: string; updated_at: string }
export interface CommentRow { id: string; clause_n: number; comment: string; mod_verdict: string; updated_at: string }
export interface ThemeRow { id: string; clause_n: number | null; label_en: string; label_te: string | null; source: "human" | "reviewer"; author_role: string }
export interface ResponseRow { clause_n: number; kind: "response" | "no_change"; text_en: string; text_te: string | null; at: string }
export interface ReportRow { snapshot_json: string; snapshot_hash: string; published_at: string }

const marks = (n: number): string => Array(n).fill("?").join(",");

export class ConsultationStore {
  constructor(private db: Db) {}

  /** Insertion order breaks ties of equal timestamps where the engine has one (SQLite); on MySQL the id does. */
  private inOrder(column: string): string { return `${column}, ${this.db.engine === "sqlite" ? "rowid" : "id"}`; }
  private async insert(table: string, row: Record<string, Param>): Promise<void> {
    const cols = Object.keys(row);
    await this.db.run(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${marks(cols.length)})`, cols.map((c) => row[c]));
  }
  private async insertIfAbsent(table: string, row: Record<string, Param>): Promise<boolean> {
    try { await this.insert(table, row); return true; }
    catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  private async count(sql: string, params: Param[]): Promise<number> { return Number((await this.db.get<{ c: number }>(sql, params))?.c ?? 0); }

  // ---- registry ----------------------------------------------------------------------------------

  async ids(): Promise<string[]> { return (await this.db.all<{ id: string }>("SELECT id FROM consultations")).map((r) => r.id); }
  get(id: string): Promise<ConsultationDbRow | undefined> { return this.db.get<ConsultationDbRow>("SELECT * FROM consultations WHERE id = ?", [id]); }
  /** The row, locked until the transaction ends. Call it first in a transaction, before any plain read. */
  lock(id: string): Promise<ConsultationDbRow | undefined> { return this.db.get<ConsultationDbRow>(this.db.forUpdate("SELECT * FROM consultations WHERE id = ?"), [id]); }

  /** Registered consultations, newest registration first. Text search ignores the case of Latin letters on both engines. */
  listPublic(f: ListFilter): Promise<ConsultationDbRow[]> {
    const where = ["status <> 'draft'", "registered_at IS NOT NULL"];
    const args: Param[] = [];
    if (f.status) { where.push("status = ?"); args.push(f.status); }
    if (f.department) { where.push("lower(department) = lower(?)"); args.push(f.department); }
    if (f.state) { where.push("scope_state = ?"); args.push(f.state); }
    if (f.q) {
      const like = "%" + f.q.replace(/[!%_]/g, "!$&") + "%";
      where.push("(lower(title_en) LIKE lower(?) ESCAPE '!' OR lower(title_te) LIKE lower(?) ESCAPE '!' OR lower(bill_ref) LIKE lower(?) ESCAPE '!')");
      args.push(like, like, like);
    }
    if (f.cursor) { where.push("(registered_at < ? OR (registered_at = ? AND id < ?))"); args.push(f.cursor[0], f.cursor[0], f.cursor[1]); }
    return this.db.all<ConsultationDbRow>(`SELECT * FROM consultations WHERE ${where.join(" AND ")} ORDER BY registered_at DESC, id DESC LIMIT 500`, args);
  }
  listAll(): Promise<ConsultationDbRow[]> { return this.db.all<ConsultationDbRow>("SELECT * FROM consultations ORDER BY created_at DESC LIMIT 200"); }
  listOwn(creator: string, department: string): Promise<ConsultationDbRow[]> {
    return this.db.all<ConsultationDbRow>("SELECT * FROM consultations WHERE creator_pseudonym = ? OR lower(department) = lower(?) ORDER BY created_at DESC LIMIT 200", [creator, department]);
  }
  dueToClose(now: string): Promise<ConsultationDbRow[]> {
    return this.db.all<ConsultationDbRow>("SELECT * FROM consultations WHERE status IN ('open','approved','in_review') AND closes_at <= ?", [now]);
  }
  closedWithoutExpired(): Promise<ConsultationDbRow[]> { return this.db.all<ConsultationDbRow>("SELECT * FROM consultations WHERE status = 'closed' AND close_reason <> 'expired_unopened'"); }

  insertDraft(d: NewDraft): Promise<void> { return this.insert("consultations", { ...d, status: "draft", version: 1 }); }
  async updateDraft(id: string, d: DraftEdit): Promise<void> {
    await this.db.run("UPDATE consultations SET title_en = ?, title_te = ?, bill_ref = ?, source_url = ?, scope_state = ?, scope_units = ?, opens_at = ?, closes_at = ?, version = version + 1, content_hash = ?, draft_json = ? WHERE id = ?",
      [d.title_en, d.title_te, d.bill_ref, d.source_url, d.scope_state, d.scope_units, d.opens_at, d.closes_at, d.content_hash, d.draft_json, id]);
  }
  async markSubmitted(id: string, at: string, hash: string): Promise<void> {
    await this.db.run("UPDATE consultations SET status = 'in_review', registered_at = COALESCE(registered_at, ?), content_hash = ? WHERE id = ?", [at, hash, id]);
  }
  async returnToDraft(id: string): Promise<void> { await this.db.run("UPDATE consultations SET status = 'draft' WHERE id = ?", [id]); }
  async approve(id: string, at: string): Promise<void> { await this.db.run("UPDATE consultations SET status = 'approved', approved_at = ? WHERE id = ?", [at, id]); }
  async open(id: string, at: string): Promise<void> { await this.db.run("UPDATE consultations SET status = 'open', published_at = ? WHERE id = ?", [at, id]); }
  /** False when it was not open, approved or in review any more. */
  async close(id: string, at: string, reason: string): Promise<boolean> {
    return (await this.db.run("UPDATE consultations SET status = 'closed', closed_at = ?, close_reason = ? WHERE id = ? AND status IN ('open','approved','in_review')", [at, reason, id])).changes > 0;
  }
  async complete(id: string, at: string): Promise<void> { await this.db.run("UPDATE consultations SET status = 'completed', completed_at = ? WHERE id = ?", [at, id]); }
  async setVersion(id: string, version: number, hash: string): Promise<void> { await this.db.run("UPDATE consultations SET version = ?, content_hash = ? WHERE id = ?", [version, hash, id]); }

  // ---- public log and versions -------------------------------------------------------------------

  log(consultationId: string, kind: string, at: string, detail: string): Promise<void> { return this.insert("consultation_log", { consultation_id: consultationId, kind, at, detail }); }
  async logEntries(consultationId: string, after: number, limit: number): Promise<{ seq: number; kind: string; at: string; detail: string }[]> {
    return this.db.all("SELECT seq, kind, at, detail FROM consultation_log WHERE consultation_id = ? AND seq > ? ORDER BY seq LIMIT ?", [consultationId, after, limit]);
  }
  async hasLog(consultationId: string, kind: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM consultation_log WHERE consultation_id = ? AND kind = ? LIMIT 1", [consultationId, kind])); }

  version(consultationId: string, version: number): Promise<VersionRow | undefined> {
    return this.db.get<VersionRow>("SELECT version, content_json, content_hash, note_en, note_te, created_at FROM consultation_versions WHERE consultation_id = ? AND version = ?", [consultationId, version]);
  }
  versions(consultationId: string): Promise<Omit<VersionRow, "content_json">[]> {
    return this.db.all("SELECT version, content_hash, note_en, note_te, created_at FROM consultation_versions WHERE consultation_id = ? ORDER BY version", [consultationId]);
  }
  /** The stored content of every version of these consultations, keyed `id|version` (one query for a whole list page). */
  async versionContents(consultationIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < consultationIds.length; i += CHUNK) {
      const c = consultationIds.slice(i, i + CHUNK);
      for (const r of await this.db.all<{ consultation_id: string; version: number; content_json: string }>(`SELECT consultation_id, version, content_json FROM consultation_versions WHERE consultation_id IN (${marks(c.length)})`, c)) {
        out.set(`${r.consultation_id}|${Number(r.version)}`, r.content_json);
      }
    }
    return out;
  }
  addVersion(consultationId: string, v: VersionRow): Promise<boolean> { return this.insertIfAbsent("consultation_versions", { consultation_id: consultationId, ...v }); }

  // ---- corrections -------------------------------------------------------------------------------

  correction(consultationId: string, id: string): Promise<CorrectionRow | undefined> {
    return this.db.get<CorrectionRow>("SELECT id, from_version, to_version, content_json, content_hash, reason_en, reason_te, status, created_at, decided_at FROM consultation_corrections WHERE id = ? AND consultation_id = ?", [id, consultationId]);
  }
  corrections(consultationId: string, status?: string): Promise<CorrectionRow[]> {
    return this.db.all<CorrectionRow>(`SELECT id, from_version, to_version, content_json, content_hash, reason_en, reason_te, status, created_at, decided_at FROM consultation_corrections
      WHERE consultation_id = ? ${status ? "AND status = ?" : ""} ORDER BY ${this.inOrder("created_at")}`, status ? [consultationId, status] : [consultationId]);
  }
  async hasPendingCorrection(consultationId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM consultation_corrections WHERE consultation_id = ? AND status = 'pending' LIMIT 1", [consultationId])); }
  addCorrection(c: NewCorrection): Promise<void> { return this.insert("consultation_corrections", { ...c }); }
  async decideCorrection(id: string, status: "applied" | "rejected", at: string): Promise<void> { await this.db.run("UPDATE consultation_corrections SET status = ?, decided_at = ? WHERE id = ?", [status, at, id]); }

  // ---- panel and audio ---------------------------------------------------------------------------

  panelReviews(consultationId: string): Promise<PanelRow[]> {
    return this.db.all<PanelRow>(`SELECT version, content_hash, decision, notes, at FROM consultation_panel_reviews WHERE consultation_id = ? ORDER BY ${this.inOrder("at")}`, [consultationId]);
  }
  /** False when this reviewer already decided on this content. */
  addPanelReview(r: { id: string; consultation_id: string; version: number; content_hash: string; reviewer_pseudonym: string; decision: string; notes: string | null; at: string }): Promise<boolean> {
    return this.insertIfAbsent("consultation_panel_reviews", { ...r });
  }
  approvals(consultationId: string, hash: string): Promise<number> {
    return this.count("SELECT COUNT(DISTINCT reviewer_pseudonym) AS c FROM consultation_panel_reviews WHERE consultation_id = ? AND content_hash = ? AND decision = 'approve'", [consultationId, hash]);
  }

  async reviewedAudio(consultationId: string, clause: number): Promise<{ group_key: string; file_id: string }[]> {
    return this.db.all("SELECT group_key, file_id FROM consultation_audio_reviews WHERE consultation_id = ? AND clause_n = ?", [consultationId, clause]);
  }
  async isAudioReviewed(consultationId: string, clause: number, group: string, fileId: string): Promise<boolean> {
    return !!(await this.db.get("SELECT 1 AS x FROM consultation_audio_reviews WHERE consultation_id = ? AND clause_n = ? AND group_key = ? AND file_id = ?", [consultationId, clause, group, fileId]));
  }
  addAudioReview(r: { id: string; consultation_id: string; clause_n: number; group_key: string; file_id: string; reviewer_pseudonym: string; at: string }): Promise<boolean> {
    return this.insertIfAbsent("consultation_audio_reviews", { ...r });
  }
  audioFile(consultationId: string, fileId: string): Promise<AudioFileRow | undefined> {
    return this.db.get<AudioFileRow>("SELECT * FROM consultation_audio_files WHERE consultation_id = ? AND file_id = ?", [consultationId, fileId]);
  }
  audioFiles(consultationId: string): Promise<AudioFileRow[]> { return this.db.all<AudioFileRow>("SELECT * FROM consultation_audio_files WHERE consultation_id = ?", [consultationId]); }
  /** Consultations closed at or before `cutoff` (ISO) that still have a recording. */
  async closedWithAudio(cutoff: string, limit: number): Promise<string[]> {
    return (await this.db.all<{ id: string }>(`SELECT DISTINCT c.id AS id FROM consultations c JOIN consultation_audio_files f ON f.consultation_id = c.id WHERE c.closed_at IS NOT NULL AND c.closed_at <= ? ORDER BY c.id LIMIT ${Math.floor(limit)}`, [cutoff])).map((r) => r.id);
  }
  async deleteAudioFile(id: string): Promise<void> { await this.db.run("DELETE FROM consultation_audio_files WHERE id = ?", [id]); }
  async replaceAudioFile(f: AudioFileRow): Promise<void> {
    await this.db.run("DELETE FROM consultation_audio_files WHERE consultation_id = ? AND file_id = ?", [f.consultation_id, f.file_id]);
    await this.insert("consultation_audio_files", { ...f });
  }

  // ---- feedback ----------------------------------------------------------------------------------

  /** The person's one row for a clause: written the first time, replaced (last edit wins) afterwards. True when it replaced a row. */
  async saveFeedback(f: FeedbackWrite): Promise<boolean> {
    const { at, ...row } = f;
    if (await this.insertIfAbsent("consultation_feedback", { ...row, created_at: at, updated_at: at })) return false;
    await this.db.run(`UPDATE consultation_feedback SET stance = ?, comment = ?, public_ok = ?, mod_verdict = ?, mod_reasons = ?, mandal = ?, tier = ?, quality = ?, net_key = ?, updated_at = ?, mod_rejected = 0, edits = edits + 1
      WHERE consultation_id = ? AND clause_n = ? AND person_key = ?`, [f.stance, f.comment, f.public_ok, f.mod_verdict, f.mod_reasons, f.mandal, f.tier, f.quality, f.net_key, at, f.consultation_id, f.clause_n, f.person_key]);
    return true;
  }
  /** One more accepted ("n") or refused ("limited") feedback request in this minute. Run it inside a transaction. */
  async bumpBurst(consultationId: string, minute: string, counter: "n" | "limited"): Promise<void> {
    await this.db.upsert("consultation_burst", { consultation_id: consultationId, minute, n: 0, limited: 0 }, ["consultation_id", "minute"], "none");
    const column = counter === "n" ? "n" : "limited";
    await this.db.run(`UPDATE consultation_burst SET ${column} = ${column} + 1 WHERE consultation_id = ? AND minute = ?`, [consultationId, minute]);
  }
  ownFeedback(consultationId: string, key: string): Promise<OwnFeedbackRow[]> {
    return this.db.all<OwnFeedbackRow>("SELECT clause_n, stance, comment, public_ok, mod_verdict, created_at, updated_at, edits FROM consultation_feedback WHERE consultation_id = ? AND person_key = ? ORDER BY clause_n", [consultationId, key]);
  }
  publicComments(consultationId: string, clause: number | null): Promise<PublicCommentRow[]> {
    return this.db.all<PublicCommentRow>(`SELECT id, clause_n, stance, comment, mandal, updated_at FROM consultation_feedback WHERE consultation_id = ? AND public_ok = 1 AND mod_verdict IN ('ok','released') AND comment IS NOT NULL ${clause ? "AND clause_n = ?" : ""} ORDER BY updated_at, id`,
      clause ? [consultationId, clause] : [consultationId]);
  }
  async mandalCounts(consultationId: string): Promise<{ clause_n: number; mandal: string; n: number }[]> {
    return this.db.all("SELECT clause_n, mandal, COUNT(*) AS n FROM consultation_feedback WHERE consultation_id = ? AND mandal IS NOT NULL GROUP BY clause_n, mandal", [consultationId]);
  }
  heldComments(consultationId: string, rejected: boolean, limit: number): Promise<HeldCommentRow[]> {
    return this.db.all<HeldCommentRow>(`SELECT id, clause_n, stance, comment, mod_reasons, public_ok, created_at, updated_at FROM consultation_feedback
      WHERE consultation_id = ? AND mod_verdict = 'hold' AND mod_rejected = ? AND comment IS NOT NULL ORDER BY updated_at, id LIMIT ?`, [consultationId, rejected ? 1 : 0, limit]);
  }
  async moderationVerdict(consultationId: string, feedbackId: string): Promise<string | undefined> {
    return (await this.db.get<{ mod_verdict: string }>("SELECT mod_verdict FROM consultation_feedback WHERE id = ? AND consultation_id = ?", [feedbackId, consultationId]))?.mod_verdict;
  }
  async setModeration(feedbackId: string, verdict: "released" | "hold", rejected: boolean): Promise<void> {
    await this.db.run("UPDATE consultation_feedback SET mod_verdict = ?, mod_rejected = ? WHERE id = ?", [verdict, rejected ? 1 : 0, feedbackId]);
  }

  // ---- figures and analysis ----------------------------------------------------------------------

  async stanceRows(consultationId: string, clause: number): Promise<{ stance: string; mandal: string | null }[]> {
    return this.db.all("SELECT stance, mandal FROM consultation_feedback WHERE consultation_id = ? AND clause_n = ?", [consultationId, clause]);
  }
  participants(consultationId: string): Promise<number> { return this.count("SELECT COUNT(DISTINCT person_key) AS c FROM consultation_feedback WHERE consultation_id = ?", [consultationId]); }
  async participantsByTier(consultationId: string): Promise<{ tier: string; c: number }[]> {
    return this.db.all("SELECT tier, COUNT(DISTINCT person_key) AS c FROM consultation_feedback WHERE consultation_id = ? GROUP BY tier ORDER BY tier", [consultationId]);
  }
  commentRows(consultationId: string, includeHeld: boolean): Promise<CommentRow[]> {
    return this.db.all<CommentRow>(`SELECT id, clause_n, comment, mod_verdict, updated_at FROM consultation_feedback WHERE consultation_id = ? AND comment IS NOT NULL AND comment <> '' ${includeHeld ? "" : "AND mod_verdict <> 'hold'"} ORDER BY clause_n, updated_at, id`, [consultationId]);
  }
  async burstMinutes(consultationId: string, threshold: number): Promise<{ minute: string; n: number; limited: number }[]> {
    return this.db.all("SELECT minute, n, limited FROM consultation_burst WHERE consultation_id = ? AND (n >= ? OR limited > 0) ORDER BY minute", [consultationId, threshold]);
  }
  async burstTotals(consultationId: string): Promise<{ limited: number; peak: number }> {
    const r = await this.db.get<{ s: number; m: number }>("SELECT COALESCE(SUM(limited),0) AS s, COALESCE(MAX(n),0) AS m FROM consultation_burst WHERE consultation_id = ?", [consultationId]);
    return { limited: Number(r?.s ?? 0), peak: Number(r?.m ?? 0) };
  }

  // ---- review coverage, themes, department responses ---------------------------------------------

  async coverage(consultationId: string): Promise<{ comments: number; human: number; machine: number; roles: { r: string; c: number }[]; machines: { r: string; c: number }[] }> {
    return {
      comments: await this.count("SELECT COUNT(*) AS c FROM consultation_feedback WHERE consultation_id = ? AND comment IS NOT NULL AND comment <> ''", [consultationId]),
      human: await this.count("SELECT COUNT(*) AS c FROM consultation_comment_reviews r JOIN consultation_feedback f ON f.id = r.feedback_id WHERE r.consultation_id = ?", [consultationId]),
      machine: await this.count("SELECT COUNT(*) AS c FROM consultation_machine_items m JOIN consultation_feedback f ON f.id = m.feedback_id WHERE m.consultation_id = ?", [consultationId]),
      roles: await this.db.all<{ r: string; c: number }>("SELECT reviewer_role AS r, COUNT(*) AS c FROM consultation_comment_reviews WHERE consultation_id = ? GROUP BY reviewer_role ORDER BY r", [consultationId]),
      machines: await this.db.all<{ r: string; c: number }>("SELECT reviewer_name AS r, COUNT(*) AS c FROM consultation_machine_items WHERE consultation_id = ? GROUP BY reviewer_name ORDER BY r", [consultationId]),
    };
  }
  async hasComment(consultationId: string, feedbackId: string): Promise<boolean> {
    return !!(await this.db.get("SELECT 1 AS x FROM consultation_feedback WHERE id = ? AND consultation_id = ? AND comment IS NOT NULL AND comment <> ''", [feedbackId, consultationId]));
  }
  addCommentReview(r: { id: string; consultation_id: string; feedback_id: string; reviewer_pseudonym: string; reviewer_role: string; at: string }): Promise<boolean> {
    return this.insertIfAbsent("consultation_comment_reviews", { ...r });
  }
  addMachineItem(r: { consultation_id: string; feedback_id: string; reviewer_name: string; at: string }): Promise<boolean> { return this.insertIfAbsent("consultation_machine_items", { ...r }); }
  addTheme(consultationId: string, t: ThemeRow & { at: string }): Promise<void> { return this.insert("consultation_themes", { consultation_id: consultationId, ...t }); }
  themes(consultationId: string): Promise<ThemeRow[]> {
    return this.db.all<ThemeRow>(`SELECT id, clause_n, label_en, label_te, source, author_role FROM consultation_themes WHERE consultation_id = ? ORDER BY ${this.inOrder("at")}`, [consultationId]);
  }
  responses(consultationId: string): Promise<ResponseRow[]> {
    return this.db.all<ResponseRow>("SELECT clause_n, kind, text_en, text_te, at FROM consultation_responses WHERE consultation_id = ? ORDER BY clause_n", [consultationId]);
  }
  /** One department response per clause; a later one replaces it. */
  async saveResponse(r: ResponseRow & { id: string; consultation_id: string; author_pseudonym: string }): Promise<void> {
    await this.db.upsert("consultation_responses", { ...r }, ["consultation_id", "clause_n"], ["kind", "text_en", "text_te", "author_pseudonym", "at"]);
  }

  // ---- closing report ----------------------------------------------------------------------------

  report(consultationId: string): Promise<ReportRow | undefined> {
    return this.db.get<ReportRow>("SELECT snapshot_json, snapshot_hash, published_at FROM consultation_reports WHERE consultation_id = ?", [consultationId]);
  }
  /** Which of these consultations have a published closing report (one query for a whole list page). */
  async reported(consultationIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < consultationIds.length; i += CHUNK) {
      const c = consultationIds.slice(i, i + CHUNK);
      for (const r of await this.db.all<{ consultation_id: string }>(`SELECT consultation_id FROM consultation_reports WHERE consultation_id IN (${marks(c.length)})`, c)) out.add(r.consultation_id);
    }
    return out;
  }
  addReport(consultationId: string, r: ReportRow & { publisher_pseudonym: string }): Promise<boolean> {
    return this.insertIfAbsent("consultation_reports", { consultation_id: consultationId, status: "published", ...r });
  }

  // ---- erasure -----------------------------------------------------------------------------------

  /** Delete the feedback rows whose keyed pseudonym is in `keys` (a person's key per consultation). Returns how many went. */
  async eraseFeedback(keys: string[]): Promise<number> {
    let n = 0;
    for (let i = 0; i < keys.length; i += CHUNK) {
      const c = keys.slice(i, i + CHUNK);
      n += (await this.db.run(`DELETE FROM consultation_feedback WHERE person_key IN (${marks(c.length)})`, c)).changes;
    }
    return n;
  }
}
