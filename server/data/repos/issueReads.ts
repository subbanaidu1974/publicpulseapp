import type { Db } from "../types";
import type { IssueRow, Row } from "./issueCore";

/** Read queries of the issues store on the data layer (S-251): feed, officer queue, metrics. Same SQL on SQLite and MySQL 8.4. */
const OPEN = "('Reported','Verified','Assigned','InProgress','Reopened')";
const lim = (n: number) => Math.max(0, Math.floor(n));
export interface FeedRow { seq: number; issue_id: string; type: string; status: string | null; village_lgd: string | null; category: string | null; department: string | null; at: string }
const feedRow = (r: FeedRow): FeedRow => ({ ...r, seq: Number(r.seq) });
const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");

export class IssueReads {
  constructor(private db: Db) {}

  /** Public events after `since`, oldest first. Assisted reports never appear; a hidden issue appears only as its takedown. */
  async feed(since: number, limit: number): Promise<FeedRow[]> {
    return (await this.db.all<FeedRow>(`SELECT e.seq, e.issue_id, e.type, e.status, e.village_lgd, e.category, e.department, e.at
      FROM issue_event e JOIN issue i ON i.id = e.issue_id WHERE e.seq > ? AND i.channel <> 'assisted' AND (i.moderation = 'ok' OR e.type = 'taken_down') ORDER BY e.seq LIMIT ${lim(limit)}`, [since])).map(feedRow);
  }
  async hasEventAfter(seq: number): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM issue_event WHERE seq > ? LIMIT 1", [seq])); }
  /** One page of visible open issues in due order. */
  openQueue(offset: number, limit: number): Promise<IssueRow[]> {
    return this.db.all<Row>(`SELECT * FROM issue WHERE moderation = 'ok' AND status IN ${OPEN} ORDER BY sla_due, id LIMIT ${lim(limit)} OFFSET ${lim(offset)}`) as Promise<IssueRow[]>;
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
  rebuttalsByTag(tag: string, limit = 5): Promise<{ text: string; at: string }[]> {
    return this.db.all<{ text: string; at: string }>(`SELECT text, at FROM officer_rebuttal WHERE officer_tag = ? ORDER BY at DESC LIMIT ${lim(limit)}`, [tag]);
  }
}
