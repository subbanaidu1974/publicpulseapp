/**
 * Assisted participation controls added after the first build (S-49): lifting a suspension, area (village, mandal, district) holds, deletion for a person
 * who lost the receipt (two-person approval), and warnings. Every action is audited. Dual-control rows share the table `assisted_switch_request`
 * (see ./store.ts, ./switch.ts); `target` names the pair, record or area.
 */
import { createHash, randomUUID } from "node:crypto";
import { auditAsync, auditPrivilegedReadAsync } from "../core";
import { issuesDb } from "../core/asyncBridge";
import { AssistedStore, type PairRow } from "../../data/repos/assisted";
import { DbError, type Db } from "../../data/types";
import { actorPseudonym } from "../core/pseudonyms";
import { getUnitAsync } from "../geo/service";
import { HttpError, clock, inUnitAsync } from "../issues/service";
import { createPlaceResolverAsync, sanitizeDescription } from "../issues/public";
import * as cfg from "./config";
import { auditErase, eraseRecord, hasStaffRole, isAdmin, isMember, pairById, pairStats, roleReaches } from "./service";

const store = (db: Db = issuesDb()) => new AssistedStore(db);
const iso = (d: Date) => d.toISOString();
const err = (status: number, message: string, code: string, extra: Record<string, unknown> = {}) => new HttpError(status, message, { code, ...extra });
const reasonOf = (v: unknown): string => {
  const r = typeof v === "string" ? v.trim() : "";
  if (r.length < 5 || r.length > 300) throw err(400, "a reason of 5 to 300 characters is required", "reason_required");
  return r;
};
const coordinatorOrAdmin = async (actor: string, village: string) => (await isAdmin(actor)) || (await roleReaches(actor, "assist_coordinator", village));
const coordinatorOrReviewer = async (actor: string, village: string) => (await roleReaches(actor, "assist_coordinator", village)) || (await roleReaches(actor, "assist_reviewer", village));
const staffInScope = async (actor: string, village: string) => (await isAdmin(actor)) || (await coordinatorOrReviewer(actor, village));

/**
 * Files a request for a second person to decide (it lapses after 72 hours). The id is derived from the action, the target and how many such
 * requests were already closed, so two identical requests filed together collide on the primary key instead of both waiting. Returns null when
 * one is already pending.
 */
export async function fileRequest(r: { action: string; target: string | null; reason: string; requested_by: string }, now: Date): Promise<{ id: string; expires_at: string } | null> {
  const s = store();
  const closed = await s.closedRequests(r.action, r.target); // read before the pending check (see issues/curation.ts proposalId)
  if (await s.pendingRequest(r.action, r.target)) return null;
  const h = createHash("sha256").update(JSON.stringify(["assisted-request", r.action, r.target, closed])).digest("hex");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  const expires_at = iso(new Date(now.getTime() + 72 * 3600_000));
  try { await s.insertRequest({ id, ...r, status: "pending", created_at: iso(now), expires_at }); }
  catch (e) { if (e instanceof DbError && e.kind === "unique") return null; throw e; }
  return { id, expires_at };
}
/** Decision times never go backwards or tie for the same switch or area, so "the latest decision" means the same on both database engines. */
export async function decisionTime(db: Db, actions: string[], target: string | null, now: Date): Promise<string> {
  const last = await store(db).latestDecidedAt(actions, target);
  return last && last >= iso(now) ? iso(new Date(Date.parse(last) + 1)) : iso(now);
}

// ---------- (a) lifting a pair's suspension ----------
const memberErased = () => err(409, "a member's account was erased: form a new pair", "member_erased");
const erasedMember = (p: PairRow) => p.member_a === "erased" || p.member_b === "erased";

/** A coordinator in scope (or an admin) lifts a MANUAL suspension. An automatic one needs two admins: requestPairReinstate, then a different admin approves (switch.ts). */
export async function reinstatePair(actor: string, pairId: string, reasonIn: unknown, now = clock.now()) {
  const pair = await pairById(pairId);
  if (!pair) throw err(404, "pair not found", "not_found");
  if (!(await coordinatorOrAdmin(actor, pair.village_lgd))) throw err(403, "not allowed for this pair", "outside_scope");
  const reason = reasonOf(reasonIn);
  if (pair.status === "active") return { id: pair.id, status: "active", already: true };
  if (pair.suspended_by === "auto") throw err(409, "an automatic suspension needs two admins to lift (dual control)", "auto_suspended_needs_dual_control");
  if (erasedMember(pair)) throw memberErased();
  await store().reinstatePair(pair.id, iso(now));
  await auditAsync(actor, "assisted.pair.reinstate", `pair:${pair.id}`, { reason, manual: true });
  return { id: pair.id, status: "active" };
}

/** An admin (with TOTP, checked by the route) files the request to lift an AUTOMATIC suspension; a different admin approves it through /switch/requests/:id/approve. */
export async function requestPairReinstate(admin: string, pairId: string, reasonIn: unknown, now = clock.now()) {
  const pair = await pairById(pairId);
  if (!pair) throw err(404, "pair not found", "not_found");
  const reason = reasonOf(reasonIn);
  if (pair.status === "active") throw err(409, "the pair is not suspended", "already_in_state");
  if (erasedMember(pair)) throw memberErased();
  await store().expireRequests(iso(now));
  const filed = await fileRequest({ action: "pair_reinstate", target: pair.id, reason, requested_by: actorPseudonym(admin) }, now);
  if (!filed) throw err(409, "an identical request is already waiting for approval", "duplicate");
  await auditAsync(admin, "assisted.pair.reinstate_request", `pair:${pair.id}`, { request: filed.id });
  return { id: filed.id, status: "pending", pair_id: pair.id };
}
/** Effect of an approved pair_reinstate request, inside the deciding transaction. Returns a refusal instead of throwing (nothing is written then). */
export async function applyPairReinstatement(tx: Db, pairId: string, now: Date): Promise<HttpError | null> {
  const pair = await store(tx).pair(pairId, true);
  if (!pair || pair.status === "active") return null;
  if (erasedMember(pair)) return memberErased();
  await store(tx).reinstatePair(pairId, iso(now));
  return null;
}

// ---------- (b) area hold ----------
const HOLD_ACTIONS = ["village_suspend", "village_resume"];
async function latestHolds() {
  const latest = new Map<string, { action: string; reason: string; at: string }>();
  for (const r of await store().areaDecisions()) latest.set(r.target, { action: r.action, reason: r.reason, at: r.decided_at });
  return latest;
}
/** True when a village is inside an area (village, mandal or district) whose latest hold request is a suspension. */
export async function villageHeld(village: string): Promise<boolean> {
  for (const [target, v] of await latestHolds()) if (v.action === "village_suspend" && (target === village || (await inUnitAsync(village, target)))) return true;
  return false;
}
/** Stop (or resume) recording for a village, mandal or district. Immediate and audited: stopping needs no second person. */
export async function setAreaHold(actor: string, unitLgd: string, hold: boolean, reasonIn: unknown, now = clock.now()) {
  const unit = typeof unitLgd === "string" ? await getUnitAsync(unitLgd, now) : null;
  if (!unit || !["village", "mandal", "district"].includes(unit.level)) throw err(400, "a village, mandal or district code is required", "invalid_unit");
  if (!(await staffInScope(actor, unit.lgd))) throw err(403, "not allowed for this area", "outside_scope");
  const reason = reasonOf(reasonIn);
  const me = actorPseudonym(actor);
  await issuesDb().tx(async (tx) => {
    const t = await decisionTime(tx, HOLD_ACTIONS, unit.lgd, now);
    await store(tx).insertRequest({ id: randomUUID(), action: hold ? "village_suspend" : "village_resume", reason, requested_by: me, status: "approved", created_at: t, expires_at: t, decided_by: me, decided_at: t, target: unit.lgd });
  });
  await auditAsync(actor, hold ? "assisted.village.suspend" : "assisted.village.resume", `unit:${unit.lgd}`, { reason });
  return { unit: unit.lgd, held: hold };
}
export async function listAreaHolds(actor: string) {
  if (!(await hasStaffRole(actor))) throw err(403, "coordinator or reviewer role required", "role_required");
  const holds = [];
  for (const [unit, v] of await latestHolds()) if (v.action === "village_suspend" && (await staffInScope(actor, unit))) holds.push({ unit, reason: v.reason, since: v.at });
  return { holds };
}

// ---------- (d) a person who lost the receipt ----------
/** Records of a pair (id, category, time, a short snippet) so the coordinator can identify the one the person points to, in the person's presence. Audited read. */
export async function pairRecords(actor: string, pairId: string) {
  const pair = await pairById(pairId);
  if (!pair) throw err(404, "pair not found", "not_found");
  if (!(await coordinatorOrAdmin(actor, pair.village_lgd))) throw err(403, "not allowed for this pair", "outside_scope");
  await auditPrivilegedReadAsync(actor, `assisted:pair_records:${pairId}`, "coordinator identifies a record for a lost-receipt deletion");
  const rows = await store().recordsOfPair(pairId);
  return { records: rows.map((r) => ({ record_id: r.issue_id, created_at: r.created_at, deleted: !!r.deleted_at, category: r.category, snippet: sanitizeDescription(r.desc_en ?? r.desc_te, 80) })) };
}

/** A coordinator or reviewer in scope asks for a record to be deleted because the person lost the receipt. Nothing is deleted until a DIFFERENT person in scope approves. */
export async function requestDeletion(actor: string, recordId: unknown, reasonIn: unknown, now = clock.now()) {
  const rec = await store().record(String(recordId));
  if (!rec) throw err(404, "record not found", "not_found");
  if (!(await coordinatorOrReviewer(actor, rec.village_lgd))) throw err(403, "not allowed for this village", "outside_scope");
  const pair = await pairById(rec.pair_id);
  if (pair && isMember(pair, actor)) throw err(403, "a pair member cannot request deletion of their own record", "own_record");
  if (rec.deleted_at) throw err(409, "already deleted", "already_deleted");
  const reason = reasonOf(reasonIn);
  await store().expireRequests(iso(now));
  const filed = await fileRequest({ action: "record_delete", target: rec.issue_id, reason, requested_by: actorPseudonym(actor) }, now);
  if (!filed) throw err(409, "a request for this record is already waiting", "duplicate");
  await auditAsync(actor, "assisted.delete_request", `issue:${rec.issue_id}`, { request: filed.id, pair: rec.pair_id });
  return { id: filed.id, status: "pending", record_id: rec.issue_id };
}
export async function listDeletionRequests(actor: string, now = clock.now()) {
  await store().expireRequests(iso(now));
  const out = [];
  for (const r of await store().pendingDeletions()) {
    const rec = await store().record(String(r.target));
    if (!rec || !(await staffInScope(actor, rec.village_lgd))) continue;
    out.push({ id: r.id, record_id: r.target, reason: r.reason, created_at: r.created_at, expires_at: r.expires_at, mine: r.requested_by === actorPseudonym(actor) });
  }
  return { requests: out };
}
export async function decideDeletion(actor: string, id: string, approve: boolean, now = clock.now()) {
  await store().expireRequests(iso(now));
  const r = await store().request(id, ["record_delete"]);
  if (!r) throw err(404, "request not found", "not_found");
  if (r.status === "expired") throw err(410, "request expired", "request_expired");
  if (r.status !== "pending") throw err(409, `request already ${r.status}`, "already_decided");
  const rec = await store().record(String(r.target));
  if (!rec) throw err(404, "record not found", "not_found");
  if (!(await staffInScope(actor, rec.village_lgd))) throw err(403, "not allowed for this village", "outside_scope");
  const pair = await pairById(rec.pair_id);
  if (pair && isMember(pair, actor)) throw err(403, "a pair member cannot decide on their own record", "own_record");
  if (approve && r.requested_by === actorPseudonym(actor)) { await auditAsync(actor, "assisted.delete_request.self_approval_refused", `request:${id}`, {}); throw err(403, "a different person must approve this request", "dual_control"); }
  const done = await issuesDb().tx(async (tx) => {
    if (!(await store(tx).decideRequest(id, approve ? "approved" : "rejected", actorPseudonym(actor), iso(now)))) return null;
    return { erased: approve && (await eraseRecord(tx, rec.issue_id, now)) };
  });
  if (!done) throw err(409, "request already decided", "already_decided");
  if (done.erased) await auditErase(actor, rec.issue_id, rec.pair_id, "approved_request");
  await auditAsync(actor, approve ? "assisted.delete_request.approve" : "assisted.delete_request.reject", `issue:${rec.issue_id}`, { request: id });
  return { id, status: approve ? "approved" : "rejected", deleted: approve };
}

// ---------- (c) warnings (they never act on their own; auto-suspension has its own threshold) ----------
export interface AssistedAlert { kind: "unconfirmed_rate" | "assisted_share"; unit: { lgd: string; name_en: string; name_te: string | null } | null; pair_id?: string; rate: number; sample: number; detail: Record<string, number> }

export async function alerts(actor: string, now = clock.now()): Promise<{ alerts: AssistedAlert[]; thresholds: Record<string, number> }> {
  if (!(await hasStaffRole(actor))) throw err(403, "coordinator or reviewer role required", "role_required");
  const place = createPlaceResolverAsync(now);
  const out: AssistedAlert[] = [];
  for (const p of await store().allPairVillages()) {
    if (!(await staffInScope(actor, p.village_lgd))) continue;
    const s = await pairStats(p.id);
    if (s.checked >= cfg.alertMinChecked() && s.not_confirmed / s.checked > cfg.alertUnconfirmedRate())
      out.push({ kind: "unconfirmed_rate", pair_id: p.id, unit: (await place(p.village_lgd)).village, rate: Math.round((s.not_confirmed / s.checked) * 1000) / 1000, sample: s.checked, detail: { not_confirmed: s.not_confirmed, checked: s.checked } });
  }
  const since = iso(new Date(now.getTime() - cfg.alertShareDays() * 86_400_000));
  const byUnit = new Map<string, { unit: AssistedAlert["unit"]; assisted: number; total: number }>();
  for (const r of await store().channelCounts(since)) {
    if (!(await staffInScope(actor, r.village_lgd))) continue;
    const pl = await place(r.village_lgd);
    for (const u of [pl.village, pl.mandal]) {
      if (!u) continue;
      const e = byUnit.get(u.lgd) ?? { unit: u, assisted: 0, total: 0 };
      e.total += r.c; if (r.channel === "assisted") e.assisted += r.c; byUnit.set(u.lgd, e);
    }
  }
  for (const e of byUnit.values()) {
    if (e.assisted > 0 && e.total >= cfg.alertShareMinIssues() && e.assisted / e.total > cfg.alertShare())
      out.push({ kind: "assisted_share", unit: e.unit, rate: Math.round((e.assisted / e.total) * 1000) / 1000, sample: e.total, detail: { assisted: e.assisted, total: e.total } });
  }
  return { alerts: out, thresholds: { unconfirmed_rate: cfg.alertUnconfirmedRate(), min_checked: cfg.alertMinChecked(), assisted_share: cfg.alertShare(), days: cfg.alertShareDays(), min_issues: cfg.alertShareMinIssues() } };
}
