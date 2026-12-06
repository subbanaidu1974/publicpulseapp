/**
 * Volunteer enrolment (S-136). The volunteer never chooses or learns the adult's PIN:
 *   1. enrol: creates a PENDING person (no PIN, flag pending_activation) plus an `enrolments` row (volunteer, context, label, status) and
 *      texts the adult's own phone the notice, an activation code and a one-time OTP (purpose "enrol").
 *   2. activate: the adult enters code + OTP (proving control of the phone) and sets their own PIN; only then does the account exist.
 * Pending accounts cannot log in, answer or attest; they expire after 72 hours (expirePendingEnrolments, run by the jobs scheduler) and are
 * deleted outright. The enrolment context (volunteer, kind, ref) stays on the row for the T2 independence check and the re-check sampler.
 */
import crypto from "node:crypto";
import { audit, auditAsync, createSessionAsync, getDb, getKeys, getSms, recordConsentAsync, registerErasureHook, registerErasureHookAsync, registerMigration, runInTransaction } from "../core";
import { identityDb } from "../core/asyncBridge";
import { CoreStore } from "../../data/repos/core";
import { EnrolmentStore } from "../../data/repos/enrolment";
import {
  PENDING_FLAG, AGE_GATE_DAYS, consumeOtp, discardOtp, getPersonAsync, hashPinAsync, lookupNumber, numberFlags, personsOnPhoneAsync, phoneHash, publicPerson, rateAllowAsync,
  smsBudgetAllow, storeOtp, weakPinReason, WEAK_PIN_MESSAGE,
} from "./service";
import type { PersonRow } from "./service";
import type { Db } from "../../data";

export const ENROLMENT_TTL_MS = 72 * 60 * 60 * 1000;
export const ENROL_CONTEXTS = ["household", "shg"] as const;
export const enrolQuota = () => Number(process.env.CIVIC_ENROL_DAILY_QUOTA || 15);

export interface EnrolmentRow {
  id: string; volunteer_id: string; context_kind: string; context_ref: string | null; label: string | null; person_id: string | null;
  notice_version: string | null; status: "pending" | "activated" | "expired" | "cancelled" | "legacy"; created_at: string; expires_at: string;
  activated_at: string | null; recheck_state: string | null; recheck_at: string | null;
}
type Fail = { ok: false; status: number; error: string; code?: string; degraded?: boolean };

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = (): string => Array.from(crypto.randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");
const normCode = (c: string): string => c.toUpperCase().replace(/[^A-Z0-9]/g, "");
const showCode = (c: string): string => c.slice(0, 4) + "-" + c.slice(4);
const codeHash = (c: string): string => getKeys().hmac("enrolcode", normCode(c));
const store = (): EnrolmentStore => new EnrolmentStore(identityDb());

/** Delete pending enrolments past their expiry (the pending person row and its OTP go with them). Returns how many. */
export function expirePendingEnrolments(now: Date = new Date()): number {
  const d = getDb();
  const rows = d.prepare("SELECT id, person_id FROM enrolments WHERE status = 'pending' AND expires_at <= ?").all(now.toISOString()) as { id: string; person_id: string | null }[];
  for (const r of rows) {
    runInTransaction(() => {
      if (r.person_id) {
        const p = d.prepare("SELECT phone_hash, flags FROM persons WHERE id = ?").get(r.person_id) as { phone_hash: string | null; flags: string } | undefined;
        if (p && (JSON.parse(p.flags) as string[]).includes(PENDING_FLAG)) {
          if (p.phone_hash) d.prepare("DELETE FROM otps WHERE phone_hash = ? AND purpose = 'enrol'").run(p.phone_hash);
          d.prepare("DELETE FROM persons WHERE id = ?").run(r.person_id);
        }
      }
      d.prepare("UPDATE enrolments SET status = 'expired', person_id = NULL, code_hash = NULL WHERE id = ?").run(r.id);
    });
    audit("system", "enrolment.expired", "enrolment:" + r.id, {});
  }
  return rows.length;
}

/** Same as expirePendingEnrolments on the async data layer. Each enrolment is ended in its own transaction, once. */
export async function expirePendingEnrolmentsAsync(now: Date = new Date()): Promise<number> {
  let n = 0;
  for (const id of await store().overdue(now.toISOString())) {
    if (!(await identityDb().tx((t) => new EnrolmentStore(t).end(id, "expired", PENDING_FLAG)))) continue;
    await auditAsync("system", "enrolment.expired", "enrolment:" + id, {});
    n++;
  }
  return n;
}

export async function createEnrolment(o: {
  volunteerId: string; phone: string; contextKind: string; contextRef?: string | null; label?: string | null; noticeVersion: string; noticeText: string; now?: Date;
}): Promise<{ ok: true; enrolmentId: string; personId: string; expiresAt: string } | Fail> {
  const now = o.now ?? new Date();
  const v = (await getPersonAsync(o.volunteerId));
  if (!v || v.role !== "volunteer") return { ok: false, status: 403, error: "only enrolled volunteers can enrol adults" };
  await expirePendingEnrolmentsAsync(now);
  if ((await personsOnPhoneAsync(o.phone)).length > 0) {
    await auditAsync(o.volunteerId, "volunteer_enrol_refused", "enrol", { reason: "number_already_registered" });
    return { ok: false, status: 409, error: "this number already has an account", code: "number_registered" };
  }
  if (!(await rateAllowAsync(`enrol:${o.volunteerId}`, enrolQuota(), 24 * 60 * 60 * 1000))) {
    await auditAsync(o.volunteerId, "volunteer_enrol_refused", "enrol", { reason: "quota" });
    return { ok: false, status: 429, error: "daily enrolment quota reached", code: "quota" };
  }
  if (!(await smsBudgetAllow(now.getTime()))) return { ok: false, status: 429, error: "sms capacity reached; try again later", code: "sms_budget", degraded: true };
  const info = await lookupNumber(o.phone); // S-162: a vendor failure is an unknown verdict, never a refusal
  if (info.voip) return { ok: false, status: 403, error: "this number cannot be used to sign up", code: "number_blocked" };

  const personId = crypto.randomUUID(), enrolmentId = crypto.randomUUID();
  const code = newCode();
  const otp = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const flags = [PENDING_FLAG, ...numberFlags(info)];
  const expires = new Date(now.getTime() + ENROLMENT_TTL_MS).toISOString();
  await identityDb().tx(async (t) => {
    const s = new EnrolmentStore(t);
    await s.addPendingPerson({ id: personId, phone_hash: phoneHash(o.phone), phone_enc: getKeys().encrypt("phone", o.phone), label: o.label ?? null, flags: JSON.stringify(flags), created_at: now.toISOString(), eligible_from: new Date(now.getTime() + AGE_GATE_DAYS * 86400000).toISOString() });
    await s.addEnrolment({ id: enrolmentId, volunteer_id: o.volunteerId, context_kind: o.contextKind, context_ref: o.contextRef ?? null, label: o.label ?? null, person_id: personId, code_hash: codeHash(code), notice_version: o.noticeVersion, created_at: now.toISOString(), expires_at: expires });
  });
  try {
    await storeOtp(o.phone, "enrol", otp, now.getTime()); // a failure here takes the same clean-up path as a failed send
    await getSms().send(o.phone, `${o.noticeText}\n\nPeople Pulse activation. Code: ${showCode(code)}  OTP: ${otp}\nEnter both in the app and choose your OWN PIN. Never tell the PIN to anyone, including the volunteer. Valid 72 hours (OTP 5 minutes).`);
  } catch {
    await identityDb().tx((t) => new EnrolmentStore(t).withdraw(enrolmentId, personId));
    await discardOtp(o.phone, "enrol");
    return { ok: false, status: 502, error: "could not deliver the notice to the adult" };
  }
  await auditAsync(o.volunteerId, "volunteer_enrolment", "person:" + personId, { contextKind: o.contextKind, contextRef: o.contextRef ?? null, notice: o.noticeVersion, status: "pending" });
  return { ok: true, enrolmentId, personId, expiresAt: expires };
}

/** The adult proves phone control (OTP) and sets their own PIN. Returns a session on success. */
export async function activateEnrolment(o: { code: string; otp: string; pin: string; now?: Date }): Promise<{ ok: true; token: string; person: ReturnType<typeof publicPerson> } | Fail> {
  const now = o.now ?? new Date();
  await expirePendingEnrolmentsAsync(now);
  const bad: Fail = { ok: false, status: 400, error: "code or OTP expired or invalid", code: "activation_invalid" };
  if (!normCode(o.code) || !/^\d{6}$/.test(o.otp)) return bad;
  const e = await store().pendingByCode(codeHash(o.code), now.toISOString());
  if (!e || !e.person_id) return bad;
  const p = (await getPersonAsync(e.person_id));
  if (!p?.phone_enc) return bad;
  if (!/^\d{4,6}$/.test(o.pin)) return { ok: false, status: 400, error: "PIN must be 4 to 6 digits" };
  if (weakPinReason(o.pin)) return { ok: false, status: 400, error: WEAK_PIN_MESSAGE, code: "weak_pin" };
  if (!(await consumeOtp(getKeys().decrypt("phone", p.phone_enc), "enrol", o.otp, now))) return bad;
  const h = await hashPinAsync(o.pin);
  const done = await identityDb().tx(async (t) => {
    const s = new EnrolmentStore(t);
    if (!(await s.markActivated(e.id, now.toISOString()))) return false; // expired or cancelled while the PIN was being hashed
    await new CoreStore(t).setPin(p.id, h.salt, h.hash, PENDING_FLAG);
    await s.startAccount(p.id, new Date(now.getTime() + AGE_GATE_DAYS * 86400000).toISOString(), now.toISOString());
    await recordConsentAsync(p.id, "signup", e.notice_version ?? "v1", t);
    await auditAsync(p.id, "enrolment.activated", "enrolment:" + e.id, { volunteer: e.volunteer_id });
    return true;
  });
  if (!done) return bad;
  return { ok: true, token: await createSessionAsync(p.id), person: publicPerson((await getPersonAsync(p.id)) as PersonRow) };
}

export async function listEnrolmentsOf(volunteerId: string): Promise<(Omit<EnrolmentRow, "volunteer_id" | "person_id">)[]> {
  await expirePendingEnrolmentsAsync();
  return (await store().ofVolunteer(volunteerId)).map((r) => ({
    id: r.id, context_kind: r.context_kind, context_ref: r.context_ref, label: r.label, notice_version: r.notice_version, status: r.status,
    created_at: r.created_at, expires_at: r.expires_at, activated_at: r.activated_at, recheck_state: r.recheck_state, recheck_at: r.recheck_at,
  }));
}

/** The volunteer withdraws a pending enrolment (frees the number). */
export async function cancelEnrolment(volunteerId: string, enrolmentId: string): Promise<boolean> {
  const done = await identityDb().tx(async (t) => {
    const s = new EnrolmentStore(t);
    return !!(await s.ownPending(volunteerId, enrolmentId)) && await s.end(enrolmentId, "cancelled", PENDING_FLAG);
  });
  if (done) await auditAsync(volunteerId, "enrolment.cancelled", "enrolment:" + enrolmentId, {});
  return done;
}

/** Enrolment context of a person (for the T2 independence check, audits and the re-check sampler), or null. */
export async function getEnrolmentContext(personId: string): Promise<{ enrolment_id: string; volunteer_id: string; context_kind: string; context_ref: string | null; label: string | null; status: string; activated_at: string | null } | null> {
  const r = await store().contextOf(personId);
  return r ? { enrolment_id: r.id, volunteer_id: r.volunteer_id, context_kind: r.context_kind, context_ref: r.context_ref, label: r.label, status: r.status, activated_at: r.activated_at } : null;
}

/**
 * Random re-check sampler: picks activated enrolments from the last `sinceDays` that were never sampled, each with probability `fraction`
 * (default 10%, env CIVIC_RECHECK_FRACTION), marks them "requested" and returns them so a reviewer can phone the adult and confirm they
 * agreed and own the account. `rng` is injectable for tests.
 */
export async function sampleEnrolmentsForRecheck(o: { fraction?: number; sinceDays?: number; limit?: number; now?: Date; rng?: () => number; markSkipped?: boolean } = {}): Promise<{ enrolment_id: string; person_id: string; volunteer_id: string; context_kind: string; context_ref: string | null }[]> {
  const now = o.now ?? new Date();
  const fraction = o.fraction ?? Number(process.env.CIVIC_RECHECK_FRACTION || 0.1);
  const rng = o.rng ?? Math.random;
  const since = new Date(now.getTime() - (o.sinceDays ?? 90) * 86400000).toISOString();
  const picked = await identityDb().tx(async (t) => {
    const s = new EnrolmentStore(t);
    const cands = await s.unsampled(since);
    const chosen = cands.filter(() => rng() < fraction);
    const out: typeof cands = [];
    for (const c of chosen.slice(0, o.limit ?? 50)) if (await s.decideDraw(c.id, "requested", now.toISOString())) out.push(c);
    // A scheduled run decides every candidate ONCE: the others are marked so that running the job again does not give them another draw
    // (which would push the sampled share towards 100%). Candidates over the limit stay undecided and get the next run.
    if (o.markSkipped) {
      const taken = new Set(chosen.map((c) => c.id));
      for (const c of cands) if (!taken.has(c.id)) await s.decideDraw(c.id, "not_sampled", now.toISOString());
    }
    return out;
  });
  if (picked.length) await auditAsync("system", "enrolment.recheck_sampled", "enrolment", { count: picked.length });
  return picked.map((c) => ({ enrolment_id: c.id, person_id: c.person_id, volunteer_id: c.volunteer_id, context_kind: c.context_kind, context_ref: c.context_ref }));
}
async function recordOn(db: Db, reviewerId: string, enrolmentId: string, outcome: "confirmed" | "disputed"): Promise<boolean> {
  return db.tx(async (t) => {
    const s = new EnrolmentStore(t);
    const e = await s.requested(enrolmentId);
    if (!e) return false;
    await s.setRecheck(enrolmentId, outcome, new Date().toISOString());
    await auditAsync(reviewerId, "enrolment.recheck_" + outcome, "enrolment:" + enrolmentId, { volunteer: e.volunteer_id });
    return true;
  });
}
/** Record the outcome of a re-check. "disputed" is audited against the volunteer so repeated disputes can be acted on. */
export function recordRecheckResult(reviewerId: string, enrolmentId: string, outcome: "confirmed" | "disputed"): Promise<boolean> { return recordOn(identityDb(), reviewerId, enrolmentId, outcome); }

/** Residents a volunteer could vouch for: declared a residence, still T1, not on the volunteer's own SIM, not enrolled by them, not already attested by them. */
export async function listAttestRequests(volunteerId: string, limit = 50): Promise<{ person_id: string; label: string | null; village: string | null }[]> {
  const v = await getPersonAsync(volunteerId);
  if (!v) return [];
  return store().attestCandidates(volunteerId, v.phone_hash, PENDING_FLAG, limit);
}

// ---------------------------------------------------------------------------------------------
// Re-check task queue (S-159). The sampler above picks a share of activated enrolments (CIVIC_RECHECK_FRACTION); each pick becomes a task that
// an INDEPENDENT volunteer (not the enrolling volunteer, not from the same organisation, not on the adult's own SIM) confirms or disputes.
// Tasks carry ids only: the adult's label and village are joined at read time, so erasing the person erases the task's content.
// ---------------------------------------------------------------------------------------------

registerMigration("identity_004_enrolment_rechecks", `
CREATE TABLE enrolment_rechecks (
  id TEXT PRIMARY KEY,
  enrolment_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','confirmed','disputed','expired')),
  created_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE UNIQUE INDEX idx_rechecks_enrolment ON enrolment_rechecks(enrolment_id);
CREATE INDEX idx_rechecks_status ON enrolment_rechecks(status, due_at);
`);

registerErasureHook("identity.enrolment_rechecks", (personId) => {
  getDb().prepare("DELETE FROM enrolment_rechecks WHERE enrolment_id IN (SELECT id FROM enrolments WHERE person_id = ?)").run(personId);
});
registerErasureHookAsync("identity.enrolment_rechecks", (personId, db) => new EnrolmentStore(db).eraseRechecksOf(personId));

export const recheckDueDays = () => Number(process.env.CIVIC_RECHECK_DUE_DAYS || 14);

export interface RecheckTask { id: string; enrolment_id: string; label: string | null; context_kind: string; context_ref: string | null; village: string | null; created_at: string; due_at: string }

/** Sample, create a task per pick, and expire overdue tasks. The scheduled job (CIVIC_RECHECK_FRACTION) calls this; each step is audited. */
export async function runRecheckSampler(o: { fraction?: number; now?: Date; rng?: () => number; limit?: number } = {}): Promise<{ sampled: number; tasks: number; expired: number }> {
  const now = o.now ?? new Date();
  const fraction = o.fraction ?? Number(process.env.CIVIC_RECHECK_FRACTION || 0.1);
  let expired = 0;
  for (const t of await store().overdueTasks(now.toISOString())) {
    if (!(await identityDb().tx((x) => new EnrolmentStore(x).expireTask(t.id, t.enrolment_id, now.toISOString())))) continue;
    await auditAsync("system", "enrolment.recheck_expired", "enrolment:" + t.enrolment_id, { task: t.id });
    expired++;
  }
  if (!(fraction > 0)) return { sampled: 0, tasks: 0, expired };
  const picked = await sampleEnrolmentsForRecheck({ fraction, now, rng: o.rng, limit: o.limit, markSkipped: true });
  const due = new Date(now.getTime() + recheckDueDays() * 86400000).toISOString();
  let tasks = 0;
  for (const p of picked) {
    const id = crypto.randomUUID();
    if (await store().addTask(id, p.enrolment_id, now.toISOString(), due)) { tasks++; await auditAsync("system", "enrolment.recheck_task", "enrolment:" + p.enrolment_id, { task: id, due }); }
  }
  return { sampled: picked.length, tasks, expired };
}

/** Is `reviewerId` independent of the volunteer who enrolled the adult (and not the adult, and not on the adult's SIM)? */
async function independentReviewer(reviewerId: string, enrolmentId: string): Promise<boolean> {
  const rv = await getPersonAsync(reviewerId);
  if (!rv || rv.role !== "volunteer") return false;
  const e = await store().enroller(enrolmentId);
  if (!e || e.vid === reviewerId || e.pid === reviewerId) return false;
  if (rv.org && e.org === rv.org) return false;
  const adult = e.pid ? await getPersonAsync(e.pid) : undefined;
  if (adult?.phone_hash && rv.phone_hash === adult.phone_hash) return false;
  return true;
}

/** Open re-check tasks this volunteer may act on (independent of the enrolling volunteer). Never returns a phone number or the enrolling volunteer. */
export async function listRecheckTasks(reviewerId: string, limit = 50): Promise<RecheckTask[]> {
  const max = Math.min(200, Math.max(1, limit));
  const out: RecheckTask[] = [];
  for (const r of await store().openTasks()) {
    if (out.length >= max) break;
    if (await independentReviewer(reviewerId, r.enrolment_id)) out.push(r);
  }
  return out;
}

export type RecheckSubmit = { ok: true; outcome: "confirmed" | "disputed" } | { ok: false; status: number; error: string };
/** An independent volunteer reports what the adult said. Audited with the reviewer as actor; a second answer is refused. */
export async function submitRecheckResult(reviewerId: string, taskId: string, outcome: string, now = new Date()): Promise<RecheckSubmit> {
  if (outcome !== "confirmed" && outcome !== "disputed") return { ok: false, status: 400, error: "outcome must be confirmed or disputed" };
  const t = await store().task(taskId);
  if (!t) return { ok: false, status: 404, error: "no such re-check task" };
  if (!(await independentReviewer(reviewerId, t.enrolment_id))) return { ok: false, status: 403, error: "only an independent volunteer can answer this re-check" };
  const answered: RecheckSubmit = { ok: false, status: 409, error: "this re-check was already answered or has expired" };
  if (t.status !== "open") return answered;
  if (t.due_at <= now.toISOString()) return { ok: false, status: 409, error: "this re-check has expired" };
  const done = await identityDb().tx(async (x) => {
    if (!(await new EnrolmentStore(x).answerTask(t.id, outcome, reviewerId, now.toISOString()))) return false;
    await recordOn(x, reviewerId, t.enrolment_id, outcome);
    return true;
  });
  return done ? { ok: true, outcome } : answered;
}
