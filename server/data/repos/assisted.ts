import type { Db, Param } from "../types";
import type { Row } from "./issueCore";

/**
 * Assisted participation tables on the data layer (S-251, S-49). They live in the issues store: assistants and staff appear only as keyed actor
 * pseudonyms, and nothing identifies the assisted person. Same SQL on SQLite and MySQL 8.4.
 */
export interface PairRow { reinstated_at: string | null; suspended_by: string | null; id: string; village_lgd: string; label: string | null; member_a: string; member_b: string; formed_by: string; status: string; suspended_reason: string | null; suspended_at: string | null; created_at: string }
export interface RecordRow { issue_id: string; pair_id: string; village_lgd: string; recheck_state: string; recheck_due: string | null; flagged: number; deleted_at: string | null; created_at: string }
export interface RequestRow { id: string; action: string; reason: string; requested_by: string; status: string; created_at: string; expires_at: string; decided_by: string | null; decided_at: string | null; target: string | null }
export interface QueueRow { issue_id: string; pair_id: string; village_lgd: string; recheck_due: string | null; flagged: number; created_at: string; category: string; desc_en: string | null; desc_te: string | null }
export interface SegmentRow { id: string; category: string; department: string; status: string; village_lgd: string; desc_en: string | null; desc_te: string | null; created_at: string; updated_at: string }
export interface NewAssistedIssue { id: string; category: string; desc_en: string | null; desc_te: string | null; village_lgd: string; department: string; moderation: "ok" | "held"; moderation_reason: string | null; sla_due: string; at: string }
export interface NewRecord { issue_id: string; pair_id: string; village_lgd: string; consent_by_a: string; consent_by_b: string; receipt_code_hash: string; recheck_state: string; recheck_due: string | null; at: string }

const record = (r: Row): RecordRow => ({ ...(r as RecordRow), flagged: Number(r.flagged) });

export class AssistedStore {
  constructor(private db: Db) {}
  private async count(sql: string, params: Param[]): Promise<number> { return Number((await this.db.get<{ c: number }>(sql, params))!.c); }

  // ---- pairs
  pair(id: string, lock = false): Promise<PairRow | undefined> {
    const sql = "SELECT * FROM assist_pair WHERE id = ?";
    return this.db.get<PairRow>(lock ? this.db.forUpdate(sql) : sql, [id]);
  }
  /** The pair these two pseudonyms form, in either order. */
  pairOfMembers(a: string, b: string): Promise<PairRow | undefined> {
    return this.db.get<PairRow>("SELECT * FROM assist_pair WHERE (member_a = ? AND member_b = ?) OR (member_a = ? AND member_b = ?) ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC, id LIMIT 1", [a, b, b, a]);
  }
  activePairOf(member: string, lock = false): Promise<PairRow | undefined> {
    const sql = "SELECT * FROM assist_pair WHERE status = 'active' AND (member_a = ? OR member_b = ?) LIMIT 1";
    return this.db.get<PairRow>(lock ? this.db.forUpdate(sql) : sql, [member, member]);
  }
  /** Holds every pair row of a village until the transaction ends, so the per-pair and per-village daily caps cannot be passed by records arriving together. */
  async lockVillagePairs(village: string): Promise<void> { await this.db.all(this.db.forUpdate("SELECT id FROM assist_pair WHERE village_lgd = ? ORDER BY id"), [village]); }
  async insertPair(p: { id: string; village_lgd: string; label: string | null; member_a: string; member_b: string; formed_by: string; at: string }): Promise<void> {
    await this.db.run("INSERT INTO assist_pair (id,village_lgd,label,member_a,member_b,formed_by,status,created_at) VALUES (?,?,?,?,?,?,'active',?)", [p.id, p.village_lgd, p.label, p.member_a, p.member_b, p.formed_by, p.at]);
  }
  pairs(): Promise<PairRow[]> { return this.db.all<PairRow>("SELECT * FROM assist_pair ORDER BY created_at DESC, id LIMIT 500"); }
  allPairVillages(): Promise<{ id: string; village_lgd: string }[]> { return this.db.all<{ id: string; village_lgd: string }>("SELECT id, village_lgd FROM assist_pair ORDER BY created_at, id"); }
  /** Only an active pair can be suspended; false when it was not active. */
  async suspendPair(id: string, by: string, reason: string, at: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE assist_pair SET status = 'suspended', suspended_reason = ?, suspended_by = ?, suspended_at = ? WHERE id = ? AND status = 'active'", [reason, by, at, id])).changes) === 1;
  }
  async reinstatePair(id: string, at: string): Promise<void> { await this.db.run("UPDATE assist_pair SET status = 'active', suspended_reason = NULL, suspended_by = NULL, suspended_at = NULL, reinstated_at = ? WHERE id = ?", [at, id]); }
  async pairCounts(id: string): Promise<{ records: number; confirmed: number; not_confirmed: number; unreachable: number; queued: number }> {
    const by = await this.db.all<{ recheck_state: string; c: number }>("SELECT recheck_state, COUNT(*) AS c FROM assisted_record WHERE pair_id = ? GROUP BY recheck_state", [id]);
    const n = (state: string) => Number(by.find((x) => x.recheck_state === state)?.c ?? 0);
    return { records: by.reduce((s, x) => s + Number(x.c), 0), confirmed: n("confirmed"), not_confirmed: n("not_confirmed"), unreachable: n("unreachable"), queued: n("queued") };
  }
  /** Re-check outcomes of a pair, optionally only those after `since` (a reinstatement). */
  async outcomes(pairId: string, since: string | null): Promise<string[]> {
    const rows = await this.db.all<{ outcome: string }>(`SELECT c.outcome FROM assist_recheck c JOIN assisted_record r ON r.issue_id = c.record_id WHERE r.pair_id = ?${since ? " AND c.at > ?" : ""}`, since ? [pairId, since] : [pairId]);
    return rows.map((r) => r.outcome);
  }

  // ---- records
  pairRecordsSince(pairId: string, since: string): Promise<number> { return this.count("SELECT COUNT(*) AS c FROM assisted_record WHERE pair_id = ? AND created_at >= ?", [pairId, since]); }
  villageRecordsSince(village: string, since: string): Promise<number> { return this.count("SELECT COUNT(*) AS c FROM assisted_record WHERE village_lgd = ? AND created_at >= ?", [village, since]); }
  pairRecordTotal(pairId: string): Promise<number> { return this.count("SELECT COUNT(*) AS c FROM assisted_record WHERE pair_id = ?", [pairId]); }
  async pairIsRisky(pairId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM assisted_record WHERE pair_id = ? AND (flagged = 1 OR recheck_state = 'not_confirmed') LIMIT 1", [pairId])); }
  /** The issue row of an assisted report: no reporter, no place beyond the village, no media. */
  async insertIssue(i: NewAssistedIssue): Promise<void> {
    await this.db.run(`INSERT INTO issue (id,category,desc_en,desc_te,village_lgd,department,status,moderation,moderation_reason,reporter_id,created_at,updated_at,sla_due,jurisdiction_lgd,channel)
      VALUES (?,?,?,?,?,?,'Reported',?,?,'assisted',?,?,?,?,'assisted')`, [i.id, i.category, i.desc_en, i.desc_te, i.village_lgd, i.department, i.moderation, i.moderation_reason, i.at, i.at, i.sla_due, i.village_lgd]);
  }
  async insertRecord(r: NewRecord): Promise<void> {
    await this.db.run("INSERT INTO assisted_record (issue_id,pair_id,village_lgd,consent_by_a,consent_by_b,consent_at,receipt_code_hash,recheck_state,recheck_due,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [r.issue_id, r.pair_id, r.village_lgd, r.consent_by_a, r.consent_by_b, r.at, r.receipt_code_hash, r.recheck_state, r.recheck_due, r.at]);
  }
  async record(issueId: string, lock = false): Promise<RecordRow | undefined> {
    const sql = "SELECT * FROM assisted_record WHERE issue_id = ?";
    const r = await this.db.get<Row>(lock ? this.db.forUpdate(sql) : sql, [issueId]);
    return r ? record(r) : undefined;
  }
  async recordByReceipt(hash: string): Promise<RecordRow | undefined> { const r = await this.db.get<Row>("SELECT * FROM assisted_record WHERE receipt_code_hash = ?", [hash]); return r ? record(r) : undefined; }
  issueSummary(id: string): Promise<{ category: string; status: string; moderation: string; updated_at: string } | undefined> {
    return this.db.get<{ category: string; status: string; moderation: string; updated_at: string }>("SELECT category, status, moderation, updated_at FROM issue WHERE id = ?", [id]);
  }
  /** Marks the record deleted; false when it already was, so the words are erased and the deletion logged once. */
  async markDeleted(issueId: string, at: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE assisted_record SET deleted_at = ?, recheck_state = CASE WHEN recheck_state IN ('queued','not_sampled') THEN 'deleted' ELSE recheck_state END, recheck_due = NULL WHERE issue_id = ? AND deleted_at IS NULL", [at, issueId])).changes) === 1;
  }
  async eraseIssueWords(id: string, at: string): Promise<void> {
    await this.db.run("UPDATE issue SET desc_en = NULL, desc_te = NULL, photo_ref = NULL, voice_ref = NULL, lat = NULL, lon = NULL, gps_enc = NULL, moderation = 'taken_down', moderation_reason = 'deleted_by_receipt', updated_at = ? WHERE id = ?", [at, id]);
  }
  async flag(issueId: string, due: string): Promise<void> {
    await this.db.run("UPDATE assisted_record SET flagged = 1, recheck_state = CASE WHEN recheck_state = 'not_sampled' THEN 'queued' ELSE recheck_state END, recheck_due = COALESCE(recheck_due, ?) WHERE issue_id = ?", [due, issueId]);
  }
  /** Re-check queue: flagged first, then by due date. */
  async queue(limit = 500): Promise<QueueRow[]> {
    const rows = await this.db.all<Row>(`SELECT r.issue_id, r.pair_id, r.village_lgd, r.recheck_due, r.flagged, r.created_at, i.category, i.desc_en, i.desc_te
      FROM assisted_record r JOIN issue i ON i.id = r.issue_id WHERE r.recheck_state = 'queued' AND r.deleted_at IS NULL ORDER BY r.flagged DESC, r.recheck_due, r.created_at, r.issue_id LIMIT ${Math.max(1, Math.floor(limit))}`);
    return rows.map((r) => ({ ...(r as QueueRow), flagged: Number(r.flagged) }));
  }
  async insertRecheck(c: { id: string; record_id: string; reviewer_id: string; outcome: string; note: string | null; at: string }): Promise<void> {
    await this.db.run("INSERT INTO assist_recheck (id,record_id,reviewer_id,outcome,note,at) VALUES (?,?,?,?,?,?)", [c.id, c.record_id, c.reviewer_id, c.outcome, c.note, c.at]);
  }
  async setRecheckState(issueId: string, state: string): Promise<void> { await this.db.run("UPDATE assisted_record SET recheck_state = ? WHERE issue_id = ?", [state, issueId]); }
  async holdIssue(id: string, reason: string, at: string): Promise<void> { await this.db.run("UPDATE issue SET moderation = 'held', moderation_reason = ?, updated_at = ? WHERE id = ?", [reason, at, id]); }
  /** Records of a pair with the words, for identifying one in the person's presence. */
  recordsOfPair(pairId: string): Promise<{ issue_id: string; created_at: string; deleted_at: string | null; category: string; desc_en: string | null; desc_te: string | null }[]> {
    return this.db.all("SELECT r.issue_id, r.created_at, r.deleted_at, i.category, i.desc_en, i.desc_te FROM assisted_record r JOIN issue i ON i.id = r.issue_id WHERE r.pair_id = ? ORDER BY r.created_at DESC, r.issue_id LIMIT 100", [pairId]);
  }
  /** The public "reported with assistance" list: visible and not deleted, newest first. */
  segment(f: { village?: string; category?: string }, limit: number): Promise<SegmentRow[]> {
    const where = ["i.channel = 'assisted'", "i.moderation = 'ok'", "r.deleted_at IS NULL"], params: Param[] = [];
    if (f.village) { where.push("i.village_lgd = ?"); params.push(f.village); }
    if (f.category) { where.push("i.category = ?"); params.push(f.category); }
    return this.db.all<SegmentRow>(`SELECT i.id, i.category, i.department, i.status, i.village_lgd, i.desc_en, i.desc_te, i.created_at, i.updated_at FROM issue i JOIN assisted_record r ON r.issue_id = i.id
      WHERE ${where.join(" AND ")} ORDER BY i.created_at DESC, i.id DESC LIMIT ${Math.max(0, Math.floor(limit))}`, params);
  }
  /** Reports per village and channel since a time (not taken down). */
  async channelCounts(since: string): Promise<{ village_lgd: string; channel: string; c: number }[]> {
    return (await this.db.all<{ village_lgd: string; channel: string; c: number }>("SELECT village_lgd, channel, COUNT(*) AS c FROM issue WHERE created_at >= ? AND moderation <> 'taken_down' GROUP BY village_lgd, channel", [since])).map((r) => ({ ...r, c: Number(r.c) }));
  }

  // ---- dual-control requests and area holds (table assisted_switch_request)
  async expireRequests(now: string): Promise<void> { await this.db.run("UPDATE assisted_switch_request SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?", [now]); }
  /** The latest approved disable or enable decides the kill switch. */
  async killAction(): Promise<string | undefined> {
    return (await this.db.get<{ action: string }>("SELECT action FROM assisted_switch_request WHERE status = 'approved' AND action IN ('disable','enable') ORDER BY decided_at DESC, created_at DESC, id DESC LIMIT 1"))?.action;
  }
  switchRequests(): Promise<RequestRow[]> { return this.db.all<RequestRow>("SELECT * FROM assisted_switch_request WHERE action IN ('disable','enable','pair_reinstate') ORDER BY created_at DESC, id LIMIT 50"); }
  request(id: string, actions: string[], lock = false): Promise<RequestRow | undefined> {
    const sql = `SELECT * FROM assisted_switch_request WHERE id = ? AND action IN (${actions.map(() => "?").join(",")})`;
    return this.db.get<RequestRow>(lock ? this.db.forUpdate(sql) : sql, [id, ...actions]);
  }
  async pendingRequest(action: string, target: string | null): Promise<boolean> {
    return !!(await this.db.get(`SELECT 1 AS x FROM assisted_switch_request WHERE status = 'pending' AND action = ?${target === null ? "" : " AND target = ?"} LIMIT 1`, target === null ? [action] : [action, target]));
  }
  closedRequests(action: string, target: string | null): Promise<number> {
    return this.count(`SELECT COUNT(*) AS c FROM assisted_switch_request WHERE status <> 'pending' AND action = ?${target === null ? "" : " AND target = ?"}`, target === null ? [action] : [action, target]);
  }
  async insertRequest(r: { id: string; action: string; reason: string; requested_by: string; status: string; created_at: string; expires_at: string; target: string | null; decided_by?: string | null; decided_at?: string | null }): Promise<void> {
    await this.db.run("INSERT INTO assisted_switch_request (id,action,reason,requested_by,status,created_at,expires_at,decided_by,decided_at,target) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [r.id, r.action, r.reason, r.requested_by, r.status, r.created_at, r.expires_at, r.decided_by ?? null, r.decided_at ?? null, r.target]);
  }
  /** Decides a pending request; false when someone else decided it first. */
  async decideRequest(id: string, status: "approved" | "rejected", by: string, at: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE assisted_switch_request SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'", [status, by, at, id])).changes) === 1;
  }
  /** The time of the latest approved decision among these actions (for one target when given), or null. */
  async latestDecidedAt(actions: string[], target: string | null): Promise<string | null> {
    const sql = `SELECT MAX(decided_at) AS at FROM assisted_switch_request WHERE status = 'approved' AND action IN (${actions.map(() => "?").join(",")})${target === null ? "" : " AND target = ?"}`;
    return (await this.db.get<{ at: string | null }>(sql, target === null ? actions : [...actions, target]))?.at ?? null;
  }
  pendingDeletions(): Promise<RequestRow[]> { return this.db.all<RequestRow>("SELECT * FROM assisted_switch_request WHERE action = 'record_delete' AND status = 'pending' ORDER BY created_at, id LIMIT 200"); }
  /** Area hold and resume decisions in the order they were taken. */
  areaDecisions(): Promise<{ action: string; target: string; reason: string; decided_at: string }[]> {
    return this.db.all("SELECT action, target, reason, decided_at FROM assisted_switch_request WHERE status = 'approved' AND action IN ('village_suspend','village_resume') ORDER BY decided_at, created_at, id");
  }
}

/** The two identity-store reads assisted participation needs (the session of the second assistant, and whether a volunteer exists). */
export class AssistantIdentity {
  constructor(private db: Db) {}
  sessionPerson(tokenHash: string): Promise<{ id: string; exp: string } | undefined> {
    return this.db.get<{ id: string; exp: string }>("SELECT p.id AS id, s.expires_at AS exp FROM sessions s JOIN persons p ON p.id = s.person_id WHERE s.token_hash = ? AND p.deleted_at IS NULL", [tokenHash]);
  }
  async personExists(id: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM persons WHERE id = ? AND deleted_at IS NULL", [id])); }
}
