import type { Db } from "../types";
import type { IssueRow, Row } from "./issueCore";

/** Read queries of the issues store on the data layer (S-251): feed, officer queue, metrics. Same SQL on SQLite and MySQL 8.4. */
const OPEN = "('Reported','Verified','Assigned','InProgress','Reopened')";
const lim = (n: number) => Math.max(0, Math.floor(n));
export interface FeedRow { seq: number; issue_id: string; type: string; status: string | null; village_lgd: string | null; category: string | null; department: string | null; at: string }
const feedRow = (r: FeedRow): FeedRow => ({ ...r, seq: Number(r.seq) });
const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");
export interface HeldRow {
  id: string; category: string; village_lgd: string; created_at: string; moderation: string; moderation_reason: string | null; mod_escalated: number;
  desc_en: string | null; desc_te: string | null; appeal_id: string | null; appeal_at: string | null; appeal_reason: string | null;
}
const PENDING_APPEAL = (col: string) => `(SELECT a.${col} FROM issue_appeal a WHERE a.issue_id = i.id AND a.status = 'pending' ORDER BY a.at, a.id LIMIT 1)`;
const LIST_COLS = "i.id, i.category, i.department, i.status, i.village_lgd, i.created_at, i.updated_at, i.resolved_at, i.esc_level, i.lat, i.lon, i.desc_en, i.desc_te, i.photo_ref, i.voice_ref, (SELECT COUNT(*) FROM issue_me_too m WHERE m.issue_id = i.id) AS support";
/** The public list query (newest first, keyset cursor). `where` holds fixed clauses chosen by the caller; every value is a parameter. */
export function publicListSql(where: string[], params: (string | number)[], after: { created: string; id: string } | null, batch = 500): { sql: string; params: (string | number)[] } {
  const all = ["i.moderation = 'ok'", "i.channel <> 'assisted'", ...where];
  if (after) all.push("(i.created_at < ? OR (i.created_at = ? AND i.id < ?))");
  return { sql: `SELECT ${LIST_COLS} FROM issue i WHERE ${all.join(" AND ")} ORDER BY i.created_at DESC, i.id DESC LIMIT ${lim(batch)}`, params: after ? [...params, after.created, after.created, after.id] : params };
}

export class IssueReads {
  constructor(private db: Db) {}

  /** Public events after `since`, oldest first. Assisted reports never appear; a hidden issue appears only as its takedown. */
  async feed(since: number, limit: number): Promise<FeedRow[]> {
    return (await this.db.all<FeedRow>(`SELECT e.seq, e.issue_id, e.type, e.status, e.village_lgd, e.category, e.department, e.at
      FROM issue_event e JOIN issue i ON i.id = e.issue_id WHERE e.seq > ? AND i.channel <> 'assisted' AND (i.moderation = 'ok' OR e.type = 'taken_down') ORDER BY e.seq LIMIT ${lim(limit)}`, [since])).map(feedRow);
  }
  async hasEventAfter(seq: number): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM issue_event WHERE seq > ? LIMIT 1", [seq])); }
  /** One page of visible open issues in due order. */
  openQueue(offset: number, limit: number, after?: [string, string] | null): Promise<IssueRow[]> {
    // `after` is the [sla_due, id] of the last row of the page before (S-277): the queue goes on from there
    return (after
      ? this.db.all<Row>(`SELECT * FROM issue WHERE moderation = 'ok' AND status IN ${OPEN} AND (sla_due > ? OR (sla_due = ? AND id > ?)) ORDER BY sla_due, id LIMIT ${lim(limit)} OFFSET ${lim(offset)}`, [after[0], after[0], after[1]])
      : this.db.all<Row>(`SELECT * FROM issue WHERE moderation = 'ok' AND status IN ${OPEN} ORDER BY sla_due, id LIMIT ${lim(limit)} OFFSET ${lim(offset)}`)) as Promise<IssueRow[]>;
  }
  /** Support count per issue (issues without support are absent). */
  async supportOf(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let n = 0; n < ids.length; n += 500) {
      const c = ids.slice(n, n + 500);
      for (const r of await this.db.all<{ issue_id: string; c: number }>(`SELECT issue_id, COUNT(*) AS c FROM issue_me_too WHERE issue_id IN (${inList(c.length)}) GROUP BY issue_id`, c)) out.set(r.issue_id, Number(r.c));
    }
    return out;
  }
  /** Visible issues for counts and department metrics: assisted reports are never part of any figure (S-49). */
  visible(): Promise<IssueRow[]> { return this.db.all<Row>("SELECT * FROM issue WHERE moderation = 'ok' AND channel <> 'assisted'") as Promise<IssueRow[]>; }
  /** One batch of the public list (at most `batch` rows; the caller applies place filters SQL cannot express). */
  async publicList(where: string[], params: (string | number)[], after: { created: string; id: string } | null, batch = 500): Promise<Row[]> {
    const q = publicListSql(where, params, after, batch);
    return (await this.db.all<Row>(q.sql, q.params)).map((r) => ({ ...r, support: Number(r.support) }));
  }
  timeline(issueId: string): Promise<{ type: string; status: string | null; at: string }[]> {
    return this.db.all<{ type: string; status: string | null; at: string }>("SELECT type, status, at FROM issue_event WHERE issue_id = ? ORDER BY seq", [issueId]);
  }
  rebuttalsOf(issueId: string): Promise<{ officer_tag: string; text: string; at: string }[]> {
    return this.db.all<{ officer_tag: string; text: string; at: string }>("SELECT officer_tag, text, at FROM officer_rebuttal WHERE issue_id = ? ORDER BY at, id", [issueId]);
  }
  /** Appeals of one issue, newest first (a pending one wins a tie: it can only be filed after the others were closed). */
  appealsOf(issueId: string): Promise<{ status: string; at: string; decided_at: string | null }[]> {
    return this.db.all<{ status: string; at: string; decided_at: string | null }>("SELECT status, at, decided_at FROM issue_appeal WHERE issue_id = ? ORDER BY at DESC, CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC", [issueId]);
  }
  /** Moderation queue, oldest first, after a (created_at, id) cursor; each row carries its pending appeal if it has one. */
  async heldPage(status: "held" | "taken_down" | "escalated", after: { created: string; id: string } | null, limit: number): Promise<HeldRow[]> {
    const where = [status === "escalated" ? "i.moderation <> 'ok' AND i.mod_escalated = 1" : "i.moderation = ?"];
    const params: string[] = status === "escalated" ? [] : [status];
    if (after) { where.push("(i.created_at > ? OR (i.created_at = ? AND i.id > ?))"); params.push(after.created, after.created, after.id); }
    const rows = await this.db.all<Row>(`SELECT i.id, i.category, i.village_lgd, i.created_at, i.moderation, i.moderation_reason, i.mod_escalated, i.desc_en, i.desc_te,
      ${PENDING_APPEAL("id")} AS appeal_id, ${PENDING_APPEAL("at")} AS appeal_at, ${PENDING_APPEAL("reason")} AS appeal_reason
      FROM issue i WHERE ${where.join(" AND ")} ORDER BY i.created_at, i.id LIMIT ${lim(limit)}`, params);
    return (rows as unknown as HeldRow[]).map((r) => ({ ...r, mod_escalated: Number(r.mod_escalated ?? 0) }));
  }
  /** Raw counts behind the moderation metrics, for reports created since `since` ("" means all). */
  async moderationCounts(since: string): Promise<{ total: number; held: number; approved: number; rejected: number; waiting: number; appeals: { at: string; decided_at: string | null }[]; reasons: string[] }> {
    const one = async (sql: string) => Number((await this.db.get<{ c: number }>(sql, [since]))!.c);
    return {
      total: await one("SELECT COUNT(*) AS c FROM issue WHERE created_at >= ?"),
      held: await one("SELECT COUNT(*) AS c FROM issue WHERE moderation_reason IS NOT NULL AND created_at >= ?"),
      approved: await one("SELECT COUNT(DISTINCT a.issue_id) AS c FROM moderation_action a JOIN issue i ON i.id = a.issue_id WHERE a.decision = 'approve' AND i.moderation_reason IS NOT NULL AND i.created_at >= ?"),
      rejected: await one("SELECT COUNT(DISTINCT a.issue_id) AS c FROM moderation_action a JOIN issue i ON i.id = a.issue_id WHERE a.decision = 'reject' AND i.created_at >= ?"),
      waiting: await one("SELECT COUNT(*) AS c FROM issue WHERE moderation = 'held' AND created_at >= ?"),
      appeals: await this.db.all<{ at: string; decided_at: string | null }>("SELECT at, decided_at FROM issue_appeal WHERE at >= ?", [since]),
      reasons: (await this.db.all<{ r: string }>("SELECT moderation_reason AS r FROM issue WHERE moderation_reason IS NOT NULL AND created_at >= ?", [since])).map((x) => x.r),
    };
  }
  rebuttalsByTag(tag: string, limit = 5): Promise<{ text: string; at: string }[]> {
    return this.db.all<{ text: string; at: string }>(`SELECT text, at FROM officer_rebuttal WHERE officer_tag = ? ORDER BY at DESC LIMIT ${lim(limit)}`, [tag]);
  }
}
