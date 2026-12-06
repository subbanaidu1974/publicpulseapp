import type { Db } from "../types";
import { IssueCore, type IssueRow, type Row } from "./issueCore";

/**
 * The periodic issue sweep on the data layer (S-251): closing confirmation windows, SLA escalation and expiry of the exact GPS point.
 * Each step is one transaction that locks the issue row and checks the state again, so two sweeps (or a sweep and a person) at the same
 * moment change an issue once. Same SQL on SQLite and MySQL 8.4.
 */
const OPEN = "('Reported','Verified','Assigned','InProgress','Reopened')";
export interface Closed { result: "Confirmed" | "Reopened"; basis: "neighbours" | "lapsed_unverified" }
export interface Escalation { fromLevel: number; level: number; jurisdiction: string; slaDue: string }

export class IssueSweep {
  constructor(private db: Db) {}

  /** Resolved issues whose confirmation window has ended. */
  async dueConfirmations(nowIso: string): Promise<IssueRow[]> {
    return this.db.all<Row>("SELECT * FROM issue WHERE status = 'Resolved' AND confirm_deadline <= ? ORDER BY confirm_deadline, id", [nowIso]) as Promise<IssueRow[]>;
  }
  /** Closes one window by the neighbours' votes. Null when it is no longer due (someone else closed it). `reopenSla` is the new due time if reopened. */
  closeConfirmation(id: string, nowIso: string, reopenSla: string): Promise<Closed | null> {
    return this.db.tx(async (t) => {
      const core = new IssueCore(t);
      const i = await core.get(id, true);
      if (!i || i.status !== "Resolved" || !i.confirm_deadline || i.confirm_deadline > nowIso) return null;
      const votes = await t.all<{ vote: string; c: number }>("SELECT vote, COUNT(*) AS c FROM issue_sample WHERE issue_id = ? AND vote IS NOT NULL GROUP BY vote", [id]);
      const yes = Number(votes.find((v) => v.vote === "confirm")?.c ?? 0), no = Number(votes.find((v) => v.vote === "reopen")?.c ?? 0);
      const done: Closed = no > yes ? { result: "Reopened", basis: "neighbours" } : { result: "Confirmed", basis: yes > 0 ? "neighbours" : "lapsed_unverified" };
      await core.update(id, done.result === "Reopened" ? { status: "Reopened", updated_at: nowIso, sla_due: reopenSla } : { status: "Confirmed", updated_at: nowIso, confirm_basis: done.basis });
      await core.addEvent(id, "status", { status: done.result, village_lgd: i.village_lgd, category: i.category, department: i.department }, nowIso);
      return done;
    });
  }
  /** Visible open issues past their due time. */
  async overdue(nowIso: string): Promise<IssueRow[]> {
    return this.db.all<Row>(`SELECT * FROM issue WHERE moderation = 'ok' AND status IN ${OPEN} AND sla_due <= ? ORDER BY sla_due, id`, [nowIso]) as Promise<IssueRow[]>;
  }
  /**
   * Moves an overdue issue up one step, or (level unchanged: already at the top) only re-arms its timer. False when the issue is no longer
   * overdue at `fromLevel`. Only a real move writes an event.
   */
  escalate(id: string, nowIso: string, e: Escalation): Promise<boolean> {
    return this.db.tx(async (t) => {
      const core = new IssueCore(t);
      const i = await core.get(id, true);
      if (!i || i.moderation !== "ok" || !OPEN.includes(`'${i.status}'`) || !i.sla_due || i.sla_due > nowIso || i.esc_level !== e.fromLevel) return false;
      if (e.level === e.fromLevel) { await core.update(id, { sla_due: e.slaDue }); return true; }
      await core.update(id, { esc_level: e.level, jurisdiction_lgd: e.jurisdiction, sla_due: e.slaDue, updated_at: nowIso });
      await core.addEvent(id, "escalated", { status: i.status, village_lgd: i.village_lgd, category: i.category, department: i.department }, nowIso);
      return true;
    });
  }
  /** S-147: forgets exact GPS points whose keeping time has passed; returns how many. */
  async purgeExactGps(nowIso: string): Promise<number> { return (await this.db.run("UPDATE issue SET gps_enc = NULL, gps_exact_until = NULL WHERE gps_enc IS NOT NULL AND gps_exact_until <= ?", [nowIso])).changes; }
}
