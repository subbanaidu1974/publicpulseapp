import { randomUUID } from "node:crypto";
import type { Db } from "../types";

/**
 * Erasure stage two on the issues store (S-251): what an account deletion unlinks from the keyed pseudonyms the person had there. Every method is
 * idempotent (a second run finds nothing left to change), takes the pseudonyms the erasure outbox collected, and uses only the handle it was built
 * with, so the caller can run all of them in one transaction of that store. Same SQL on SQLite and MySQL.
 */
const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");
const erasedTag = () => "erased:" + randomUUID().replace(/-/g, "").slice(0, 16);

export class IssueErasure {
  constructor(private db: Db) {}

  /** Runs `fn` over chunks of at most 500 pseudonyms (SQLite variable limit). */
  private async chunks(subjects: string[], fn: (c: string[], ph: string) => Promise<void>): Promise<void> {
    for (let i = 0; i < subjects.length; i += 500) { const c = subjects.slice(i, i + 500); await fn(c, inList(c.length)); }
  }

  /** The issue stays (a public record); it loses the reporter link and the exact point. */
  reporter(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => { await this.db.run(`UPDATE issue SET reporter_id='erased', gps_enc=NULL, gps_exact_until=NULL WHERE reporter_id IN (${ph})`, c); });
  }
  /** Support counts survive: each row moves to its own random reference. */
  meToo(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => {
      const rows = await this.db.all<{ issue_id: string; person_id: string }>(`SELECT issue_id, person_id FROM issue_me_too WHERE person_id IN (${ph})`, c);
      for (const r of rows) await this.db.run("UPDATE issue_me_too SET person_id=?, self=0 WHERE issue_id=? AND person_id=?", [erasedTag(), r.issue_id, r.person_id]);
    });
  }
  samples(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => { await this.db.run(`DELETE FROM issue_sample WHERE person_id IN (${ph})`, c); });
  }
  appeals(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => { await this.db.run(`UPDATE issue_appeal SET person_id='erased', reason=NULL WHERE person_id IN (${ph})`, c); });
  }
  officerRebuttals(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => { await this.db.run(`UPDATE officer_rebuttal SET author_id=NULL WHERE author_id IN (${ph})`, c); });
  }
  /** Moderation decisions and lexicon proposals lose the moderator link; approvals inside the JSON list are replaced one by one. */
  async moderation(subjects: string[]): Promise<void> {
    await this.chunks(subjects, async (c, ph) => {
      await this.db.run(`UPDATE moderation_action SET actor_id='erased', note=NULL WHERE actor_id IN (${ph})`, c);
      await this.db.run(`UPDATE lexicon_change SET proposer_id='erased' WHERE proposer_id IN (${ph})`, c);
      await this.db.run(`UPDATE lexicon_change SET rejected_by='erased' WHERE rejected_by IN (${ph})`, c);
    });
    const set = new Set(subjects);
    for (const r of await this.db.all<{ id: string; approvals: string }>("SELECT id, approvals FROM lexicon_change WHERE approvals <> '[]'")) {
      const list = JSON.parse(r.approvals) as string[];
      if (!list.some((x) => set.has(x))) continue;
      await this.db.run("UPDATE lexicon_change SET approvals=? WHERE id=?", [JSON.stringify(list.map((x) => (set.has(x) ? "erased" : x))), r.id]);
    }
  }
  /** An official reply stays (public record) without the pseudonymous author or moderator link. */
  repReply(subjects: string[]): Promise<void> {
    return this.chunks(subjects, async (c, ph) => {
      await this.db.run(`UPDATE rep_reply SET author_id = NULL WHERE author_id IN (${ph})`, c);
      await this.db.run(`UPDATE rep_reply SET decided_by = NULL WHERE decided_by IN (${ph})`, c);
      await this.db.run(`UPDATE grievance_link SET requested_by = NULL WHERE requested_by IN (${ph})`, c);
    });
  }
  /** Assistant pairs lose the person; a pair that loses a member is suspended. Records, re-check outcomes and receipts stay. */
  assistedPseudonyms(subjects: string[], nowIso = new Date().toISOString()): Promise<void> {
    return this.chunks(subjects, async (c, ph) => {
      await this.db.run(`UPDATE assist_pair SET status='suspended', suspended_reason=COALESCE(suspended_reason,'member erased'), suspended_at=COALESCE(suspended_at, ?) WHERE status='active' AND (member_a IN (${ph}) OR member_b IN (${ph}))`, [nowIso, ...c, ...c]);
      for (const sql of [
        `UPDATE assist_pair SET member_a='erased' WHERE member_a IN (${ph})`,
        `UPDATE assist_pair SET member_b='erased' WHERE member_b IN (${ph})`,
        `UPDATE assist_pair SET formed_by='erased' WHERE formed_by IN (${ph})`,
        `UPDATE assist_pair SET suspended_by='erased' WHERE suspended_by IN (${ph})`,
        `UPDATE assisted_record SET consent_by_a='erased' WHERE consent_by_a IN (${ph})`,
        `UPDATE assisted_record SET consent_by_b='erased' WHERE consent_by_b IN (${ph})`,
        `UPDATE assist_recheck SET reviewer_id='erased', note=NULL WHERE reviewer_id IN (${ph})`,
        `UPDATE assisted_switch_request SET requested_by='erased' WHERE requested_by IN (${ph})`,
        `UPDATE assisted_switch_request SET decided_by='erased' WHERE decided_by IN (${ph})`,
      ]) await this.db.run(sql, c);
    });
  }
  /** In-flight IVR calls that carry the person's keys. */
  async ivrCalls(subjects: string[]): Promise<void> {
    for (const p of subjects) await this.db.run("DELETE FROM ivr_call WHERE person_keys LIKE ?", [`% ${p} %`]);
  }
}
