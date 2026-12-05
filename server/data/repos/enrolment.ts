/** Volunteer enrolment and its re-check tasks (S-136, S-159) on the data layer (S-250). Same SQL on SQLite and MySQL. */
import { DbError, type Db } from "../types";

export interface EnrolmentRecord {
  id: string; volunteer_id: string; context_kind: string; context_ref: string | null; label: string | null; person_id: string | null;
  notice_version: string | null; status: "pending" | "activated" | "expired" | "cancelled" | "legacy"; created_at: string; expires_at: string;
  activated_at: string | null; recheck_state: string | null; recheck_at: string | null;
}
export interface NewEnrolment { id: string; volunteer_id: string; context_kind: string; context_ref: string | null; label: string | null; person_id: string; code_hash: string; notice_version: string; created_at: string; expires_at: string }
export interface NewPendingPerson { id: string; phone_hash: string; phone_enc: string; label: string | null; flags: string; created_at: string; eligible_from: string }
export interface SampleCandidate { id: string; person_id: string; volunteer_id: string; context_kind: string; context_ref: string | null }
export interface RecheckRow { id: string; enrolment_id: string; label: string | null; context_kind: string; context_ref: string | null; village: string | null; created_at: string; due_at: string }

const flagsOf = (text: string | null): string[] => {
  try { const v: unknown = JSON.parse(text || "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
};

export class EnrolmentStore {
  constructor(private db: Db) {}

  /** The account that exists only to be activated: lowest tier, no PIN. Call with addEnrolment in one transaction. */
  async addPendingPerson(p: NewPendingPerson): Promise<void> {
    await this.db.run("INSERT INTO persons (id, tier, phone_hash, phone_enc, label, flags, created_at, eligible_from) VALUES (?, 'T0', ?, ?, ?, ?, ?, ?)",
      [p.id, p.phone_hash, p.phone_enc, p.label, p.flags, p.created_at, p.eligible_from]);
  }
  async addEnrolment(e: NewEnrolment): Promise<void> {
    await this.db.run("INSERT INTO enrolments (id, volunteer_id, context_kind, context_ref, label, person_id, code_hash, notice_version, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)",
      [e.id, e.volunteer_id, e.context_kind, e.context_ref, e.label, e.person_id, e.code_hash, e.notice_version, e.created_at, e.expires_at]);
  }
  /** Removes an enrolment that never reached the adult (the message could not be sent). Call inside a transaction. */
  async withdraw(enrolmentId: string, personId: string): Promise<void> {
    await this.db.run("DELETE FROM persons WHERE id = ?", [personId]);
    await this.db.run("DELETE FROM enrolments WHERE id = ?", [enrolmentId]);
  }

  /**
   * Ends a PENDING enrolment as expired or cancelled: the account and its activation code go, but only if the account is still pending.
   * Returns false when the enrolment is no longer pending. Call inside a transaction.
   */
  async end(enrolmentId: string, status: "expired" | "cancelled", pendingFlag: string): Promise<boolean> {
    const e = await this.db.get<{ person_id: string | null }>(this.db.forUpdate("SELECT person_id FROM enrolments WHERE id = ? AND status = 'pending'"), [enrolmentId]);
    if (!e) return false;
    if (e.person_id) {
      const p = await this.db.get<{ phone_hash: string | null; flags: string | null }>(this.db.forUpdate("SELECT phone_hash, flags FROM persons WHERE id = ?"), [e.person_id]);
      if (p && flagsOf(p.flags).includes(pendingFlag)) {
        if (p.phone_hash) await this.db.run("DELETE FROM otps WHERE phone_hash = ? AND purpose = 'enrol'", [p.phone_hash]);
        await this.db.run("DELETE FROM persons WHERE id = ?", [e.person_id]);
      }
    }
    await this.db.run("UPDATE enrolments SET status = ?, person_id = NULL, code_hash = NULL WHERE id = ?", [status, enrolmentId]);
    return true;
  }
  async overdue(nowIso: string): Promise<string[]> {
    return (await this.db.all<{ id: string }>("SELECT id FROM enrolments WHERE status = 'pending' AND expires_at <= ?", [nowIso])).map((r) => r.id);
  }
  pendingByCode(codeHash: string, nowIso: string): Promise<EnrolmentRecord | undefined> {
    return this.db.get<EnrolmentRecord>("SELECT * FROM enrolments WHERE code_hash = ? AND status = 'pending' AND expires_at > ?", [codeHash, nowIso]);
  }
  /** Marks a pending enrolment activated and spends its code. True for exactly one caller. */
  async markActivated(enrolmentId: string, atIso: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE enrolments SET status = 'activated', activated_at = ?, code_hash = NULL WHERE id = ? AND status = 'pending'", [atIso, enrolmentId])).changes) > 0;
  }
  async startAccount(personId: string, eligibleFromIso: string, atIso: string): Promise<void> {
    await this.db.run("UPDATE persons SET eligible_from = ?, last_active_at = ? WHERE id = ?", [eligibleFromIso, atIso, personId]);
  }
  ofVolunteer(volunteerId: string): Promise<EnrolmentRecord[]> {
    return this.db.all<EnrolmentRecord>("SELECT * FROM enrolments WHERE volunteer_id = ? ORDER BY created_at DESC LIMIT 200", [volunteerId]);
  }
  ownPending(volunteerId: string, enrolmentId: string): Promise<{ id: string } | undefined> {
    return this.db.get<{ id: string }>("SELECT id FROM enrolments WHERE id = ? AND volunteer_id = ? AND status = 'pending'", [enrolmentId, volunteerId]);
  }
  contextOf(personId: string): Promise<{ id: string; volunteer_id: string; context_kind: string; context_ref: string | null; label: string | null; status: string; activated_at: string | null } | undefined> {
    return this.db.get("SELECT id, volunteer_id, context_kind, context_ref, label, status, activated_at FROM enrolments WHERE person_id = ? AND status IN ('activated','legacy','pending') ORDER BY created_at DESC LIMIT 1", [personId]);
  }

  // ---- re-check sampling and tasks ----
  unsampled(sinceIso: string): Promise<SampleCandidate[]> {
    return this.db.all<SampleCandidate>("SELECT id, person_id, volunteer_id, context_kind, context_ref FROM enrolments WHERE status = 'activated' AND recheck_state IS NULL AND activated_at >= ? ORDER BY activated_at", [sinceIso]);
  }
  /** Decides one enrolment's draw. True only if it was still undecided, so two samplers never decide it twice. */
  async decideDraw(enrolmentId: string, state: "requested" | "not_sampled", atIso: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE enrolments SET recheck_state = ?, recheck_at = ? WHERE id = ? AND recheck_state IS NULL", [state, atIso, enrolmentId])).changes) > 0;
  }
  requested(enrolmentId: string): Promise<{ volunteer_id: string } | undefined> {
    return this.db.get<{ volunteer_id: string }>(this.db.forUpdate("SELECT volunteer_id FROM enrolments WHERE id = ? AND recheck_state = 'requested'"), [enrolmentId]);
  }
  async setRecheck(enrolmentId: string, state: string, atIso: string): Promise<void> {
    await this.db.run("UPDATE enrolments SET recheck_state = ?, recheck_at = ? WHERE id = ?", [state, atIso, enrolmentId]);
  }
  /** A new open task for an enrolment; false when it already has one. */
  async addTask(id: string, enrolmentId: string, createdIso: string, dueIso: string): Promise<boolean> {
    try { await this.db.run("INSERT INTO enrolment_rechecks (id, enrolment_id, status, created_at, due_at) VALUES (?, ?, 'open', ?, ?)", [id, enrolmentId, createdIso, dueIso]); return true; }
    catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  overdueTasks(nowIso: string): Promise<{ id: string; enrolment_id: string }[]> {
    return this.db.all<{ id: string; enrolment_id: string }>("SELECT id, enrolment_id FROM enrolment_rechecks WHERE status = 'open' AND due_at <= ?", [nowIso]);
  }
  /** Expires an open task and its enrolment's request. False when the task was answered meanwhile. Call inside a transaction. */
  async expireTask(taskId: string, enrolmentId: string, atIso: string): Promise<boolean> {
    if (Number((await this.db.run("UPDATE enrolment_rechecks SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'open'", [atIso, taskId])).changes) === 0) return false;
    await this.db.run("UPDATE enrolments SET recheck_state = 'expired', recheck_at = ? WHERE id = ? AND recheck_state = 'requested'", [atIso, enrolmentId]);
    return true;
  }
  openTasks(): Promise<RecheckRow[]> {
    return this.db.all<RecheckRow>(
      `SELECT t.id AS id, t.enrolment_id AS enrolment_id, t.created_at AS created_at, t.due_at AS due_at, e.context_kind AS context_kind, e.context_ref AS context_ref,
              p.label AS label, p.residence_unit AS village
         FROM enrolment_rechecks t JOIN enrolments e ON e.id = t.enrolment_id LEFT JOIN persons p ON p.id = e.person_id
        WHERE t.status = 'open' ORDER BY t.due_at LIMIT 500`);
  }
  task(taskId: string): Promise<{ id: string; enrolment_id: string; status: string; due_at: string } | undefined> {
    return this.db.get("SELECT id, enrolment_id, status, due_at FROM enrolment_rechecks WHERE id = ?", [taskId]);
  }
  /** Answers an open task. True for exactly one caller. */
  async answerTask(taskId: string, outcome: "confirmed" | "disputed", reviewerId: string, atIso: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE enrolment_rechecks SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'open'", [outcome, atIso, reviewerId, taskId])).changes) > 0;
  }
  /** Who enrolled the adult of an enrolment, and that volunteer's organisation. */
  enroller(enrolmentId: string): Promise<{ vid: string; pid: string | null; org: string | null } | undefined> {
    return this.db.get("SELECT e.volunteer_id AS vid, e.person_id AS pid, v.org AS org FROM enrolments e LEFT JOIN persons v ON v.id = e.volunteer_id WHERE e.id = ?", [enrolmentId]);
  }

  /**
   * Residents a volunteer could vouch for: declared a residence, still T1, not pending, not on the volunteer's SIM, not enrolled by them and
   * not already attested by them.
   */
  attestCandidates(volunteerId: string, volunteerPhoneHash: string | null, pendingFlag: string, limit: number): Promise<{ person_id: string; label: string | null; village: string | null }[]> {
    return this.db.all(
      `SELECT p.id AS person_id, p.label AS label, p.residence_unit AS village FROM persons p
        WHERE p.deleted_at IS NULL AND p.tier = 'T1' AND p.residence_declared_at IS NOT NULL AND p.id <> ?
          AND (p.phone_hash IS NULL OR p.phone_hash <> ?)
          AND p.flags NOT LIKE ?
          AND NOT EXISTS (SELECT 1 FROM attestations a WHERE a.subject_id = p.id AND a.attestor_id = ?)
          AND NOT EXISTS (SELECT 1 FROM enrolments e WHERE e.person_id = p.id AND e.volunteer_id = ? AND e.status IN ('activated','legacy'))
        ORDER BY p.residence_declared_at LIMIT ${Math.min(200, Math.max(1, Math.floor(limit) || 1))}`,
      [volunteerId, volunteerPhoneHash ?? "", `%${pendingFlag}%`, volunteerId, volunteerId]);
  }

  /** Account erasure: the re-check tasks of the person's enrolments go. */
  async eraseRechecksOf(personId: string): Promise<void> {
    await this.db.run("DELETE FROM enrolment_rechecks WHERE enrolment_id IN (SELECT id FROM enrolments WHERE person_id = ?)", [personId]);
  }
}
