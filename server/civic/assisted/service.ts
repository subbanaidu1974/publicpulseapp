/**
 * Assisted participation service (S-49, docs/ASSISTED_PARTICIPATION.md). Two enrolled volunteers, both signed in on the request, record an
 * issue for a consenting adult who is present. The record carries channel 'assisted', a pair id and a village, and NOTHING about the adult.
 */
import { randomInt, randomUUID } from "node:crypto";
import { auditAsync, auditPrivilegedReadAsync, getKeys, hasRoleAsync, listRolesDetailedAsync } from "../core";
import { identityDb, issuesDb } from "../core/asyncBridge";
import { AssistantIdentity, AssistedStore, type PairRow } from "../../data/repos/assisted";
import { IssueCore } from "../../data/repos/issueCore";
import type { Db } from "../../data/types";
import { actorPseudonym } from "../core/pseudonyms";
import { rateAllowAsync } from "../identity/service";
import { getUnitAsync } from "../geo/service";
import { CATEGORIES, HttpError, assessText, clock, inUnitAsync, placeNamesAsync } from "../issues/service";
import { createPlaceResolverAsync, sanitizeDescription } from "../issues/public";
import * as cfg from "./config";
import { villageHeld } from "./controls";
import "./store";

const store = (db: Db = issuesDb()) => new AssistedStore(db);
const identity = () => new AssistantIdentity(identityDb());
const iso = (d: Date) => d.toISOString();
const err = (status: number, message: string, code: string, extra: Record<string, unknown> = {}) => new HttpError(status, message, { code, ...extra });

/** Random draw for the re-check sample; tests replace it. */
const defaultRng = () => randomInt(0, 1_000_000) / 1_000_000;
let rng: () => number = defaultRng;
export function setAssistedRandom(fn: (() => number) | null): void { rng = fn ?? defaultRng; }

// ---------- who is who ----------
/** Person behind a session token (the second assistant authenticates with their own token on the same request). Does not touch the session. */
export async function personFromToken(token: string): Promise<string | null> {
  if (!token) return null;
  try {
    const row = await identity().sessionPerson(getKeys().hmac("session", token));
    return row && row.exp >= new Date().toISOString() ? row.id : null;
  } catch { return null; }
}

/** Does the person hold the role with a grant that reaches the village (an empty grant reaches everywhere)? */
export async function roleReaches(personId: string, role: "assist_coordinator" | "assist_reviewer", village: string): Promise<boolean> {
  if (!(await hasRoleAsync(personId, role))) return false;
  for (const g of await listRolesDetailedAsync(personId)) if (g.role === role && (!g.jurisdiction || (await inUnitAsync(village, g.jurisdiction)))) return true;
  return false;
}
export const isAdmin = (p: string) => hasRoleAsync(p, "admin");
export const hasStaffRole = async (p: string) => (await isAdmin(p)) || (await hasRoleAsync(p, "assist_coordinator")) || (await hasRoleAsync(p, "assist_reviewer"));

export const pairById = (id: string) => store().pair(id);
export const isMember = (p: PairRow, personId: string) => { const a = actorPseudonym(personId); return p.member_a === a || p.member_b === a; };

// ---------- pairs ----------
export async function createPair(coordinator: string, b: { village_lgd?: unknown; member_a?: unknown; member_b?: unknown; label?: unknown }, now = clock.now()) {
  const village = typeof b.village_lgd === "string" ? await getUnitAsync(b.village_lgd, now) : null;
  if (!village || village.level !== "village") throw err(400, "village_lgd must be a valid village", "invalid_village");
  if (!(await roleReaches(coordinator, "assist_coordinator", village.lgd))) throw err(403, "you are not a coordinator for this village", "outside_scope");
  const a = typeof b.member_a === "string" ? b.member_a.trim() : "", c = typeof b.member_b === "string" ? b.member_b.trim() : "";
  if (!a || !c) throw err(400, "two volunteers are required", "two_assistants_required");
  if (a === c) throw err(400, "the two assistants must be different people", "two_assistants_required");
  if (a === coordinator || c === coordinator) throw err(403, "a coordinator cannot be a member of a pair they form", "coordinator_not_member");
  const paired = () => err(409, "this volunteer is already in an active pair", "already_paired");
  for (const m of [a, c]) {
    if (!(await identity().personExists(m))) throw err(404, "volunteer not found", "volunteer_not_found");
    if (!(await hasRoleAsync(m, "volunteer"))) throw err(409, "each assistant must be an enrolled volunteer", "not_a_volunteer");
    if (await store().activePairOf(actorPseudonym(m))) throw paired();
  }
  const label = typeof b.label === "string" ? (sanitizeDescription(b.label, 60) ?? null) : null;
  const id = randomUUID();
  // checked again under lock inside the transaction, so two coordinators cannot pair the same volunteer at the same moment
  const made = await issuesDb().tx(async (tx) => {
    const s = store(tx);
    for (const m of [a, c]) if (await s.activePairOf(actorPseudonym(m), true)) return false;
    await s.insertPair({ id, village_lgd: village.lgd, label, member_a: actorPseudonym(a), member_b: actorPseudonym(c), formed_by: actorPseudonym(coordinator), at: iso(now) });
    return true;
  });
  if (!made) throw paired();
  await auditAsync(coordinator, "assisted.pair.create", `pair:${id}`, { village: village.lgd });
  return { id, village_lgd: village.lgd, label, status: "active" };
}

export async function pairStats(id: string) {
  const c = await store().pairCounts(id);
  const checked = c.confirmed + c.not_confirmed;
  return { records: c.records, queued: c.queued, confirmed: c.confirmed, not_confirmed: c.not_confirmed, unreachable: c.unreachable, checked, not_confirmed_rate: checked ? Math.round((c.not_confirmed / checked) * 1000) / 1000 : null };
}

/** Coordinators and reviewers see the pairs whose village their grant reaches; admins see all. Members are never named (only pseudonyms are stored). */
export async function listPairs(actor: string) {
  if (!(await hasStaffRole(actor))) throw err(403, "coordinator or reviewer role required", "role_required");
  const rows = await store().pairs();
  const admin = await isAdmin(actor);
  const mine: PairRow[] = [];
  for (const p of rows) if (admin || (await roleReaches(actor, "assist_coordinator", p.village_lgd)) || (await roleReaches(actor, "assist_reviewer", p.village_lgd))) mine.push(p);
  await auditPrivilegedReadAsync(actor, "assisted:pairs", "list assisted pairs");
  const place = createPlaceResolverAsync();
  const pairs = [];
  for (const p of mine) {
    pairs.push({
      id: p.id, village: (await place(p.village_lgd)).village ?? { lgd: p.village_lgd, name_en: p.village_lgd, name_te: null }, label: p.label, status: p.status, suspended_reason: p.suspended_reason,
      created_at: p.created_at, suspended_at: p.suspended_at, ...(await pairStats(p.id)),
    });
  }
  return { pairs };
}

export async function suspendPair(actor: string, pairId: string, reasonIn: unknown, now = clock.now()) {
  const pair = await pairById(pairId);
  if (!pair) throw err(404, "pair not found", "not_found");
  const ok = (await isAdmin(actor)) || (await roleReaches(actor, "assist_coordinator", pair.village_lgd)) || (await roleReaches(actor, "assist_reviewer", pair.village_lgd));
  if (!ok) throw err(403, "not allowed for this pair", "outside_scope");
  const reason = typeof reasonIn === "string" ? reasonIn.trim() : "";
  if (reason.length < 5 || reason.length > 300) throw err(400, "a reason of 5 to 300 characters is required", "reason_required");
  if (pair.status !== "active") return { id: pair.id, status: pair.status, already: true };
  if (!(await store().suspendPair(pair.id, actorPseudonym(actor), reason, iso(now)))) return { id: pair.id, status: "suspended", already: true };
  await auditAsync(actor, "assisted.pair.suspend", `pair:${pair.id}`, { reason });
  return { id: pair.id, status: "suspended" };
}

/** For the signed-in volunteer: are they in an active pair, and where? (The partner is never named.) */
export async function myPair(personId: string) {
  const p = await store().activePairOf(actorPseudonym(personId));
  if (!p) return { in_pair: false as const };
  const v = (await createPlaceResolverAsync()(p.village_lgd)).village;
  return { in_pair: true as const, pair_id: p.id, village: v ?? { lgd: p.village_lgd, name_en: p.village_lgd, name_te: null }, label: p.label, status: p.status };
}

// ---------- the content linter for assisted entries ----------
const PARTY_EN = /\b(party|parties|candidates?|mla|mp|minister|elections?|campaign|manifesto|polling|voters?|votes?|voting|ballot|tdp|ysrcp|ycp|bjp|congress|janasena|jsp|brs|trs|cpi|cpm|aimim)\b/i;
const PARTY_TE = /(పార్టీ|అభ్యర్థి|ఎమ్మెల్యే|ఎంపీ|మంత్రి|ఎన్నిక|ప్రచారం|మేనిఫెస్టో|ఓటు|వోటు|ఓటర్|వోటర్|తెలుగుదేశం|టీడీపీ|వైసీపీ|వైఎస్సార్సీపీ|బీజేపీ|కాంగ్రెస్|జనసేన|బీఆర్ఎస్)/;
export const mentionsPartyOrCandidate = (text: string): boolean => PARTY_EN.test(text) || PARTY_TE.test(text);

// ---------- recording ----------
const FORBIDDEN_FIELDS = ["name", "person_name", "full_name", "phone", "mobile", "msisdn", "aadhaar", "aadhar", "dob", "age", "address", "person_id", "voter_id", "email", "photo_ref", "voice_ref", "lat", "lon", "gps"];
export const CONSENT_TICKS = ["adult", "explained", "willing_self", "deletion_known"] as const;
const RECEIPT_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const newReceiptCode = (): string => { let s = ""; for (let i = 0; i < 12; i++) s += RECEIPT_ALPHABET[randomInt(0, RECEIPT_ALPHABET.length)]; return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`; };
export const normaliseReceipt = (code: unknown): string => String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const receiptHash = (code: unknown): string => getKeys().hmac("assist-receipt", normaliseReceipt(code));

function checkConsent(label: string, v: unknown) {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const missing = CONSENT_TICKS.filter((k) => o[k] !== true);
  if (missing.length) throw err(422, `consent ticks missing for assistant ${label}`, "consent_required", { assistant: label, missing });
}

export interface RecordInput { category?: unknown; description_en?: unknown; description_te?: unknown; village_lgd?: unknown; adult_attested?: unknown; consent_a?: unknown; consent_b?: unknown; [k: string]: unknown }

export async function recordIssue(a: string, b: string, body: RecordInput, now = clock.now()) {
  if (!a || !b || a === b) throw err(401, "two different signed-in assistants are required", "two_assistants_required");
  if (!(await rateAllowAsync("assist:" + a, cfg.assistantPerMinute(), 60_000, now.getTime()))) throw err(429, "too many requests; wait a minute", "rate_limited");
  const stored = await store().pairOfMembers(actorPseudonym(a), actorPseudonym(b));
  if (!stored) throw err(403, "these two people are not a formed pair", "not_a_pair");
  const suspendedErr = () => err(403, "this pair is suspended", "pair_suspended");
  if (stored.status !== "active") throw suspendedErr();
  if (await villageHeld(stored.village_lgd)) throw err(403, "assisted recording is paused for this village", "village_suspended");

  for (const k of FORBIDDEN_FIELDS) if (k in body) throw err(400, `field "${k}" is not accepted: nothing about the person is recorded`, "personal_field_not_allowed", { field: k });
  if (body.minor === true || body.adult_attested !== true) throw err(422, "both assistants must attest that the person is an adult (18 or over)", "adult_required");
  checkConsent("a", body.consent_a); checkConsent("b", body.consent_b);

  const cat = CATEGORIES[String(body.category)];
  if (!cat) throw err(400, "unknown category", "unknown_category", { categories: Object.keys(CATEGORIES) });
  const en = typeof body.description_en === "string" ? body.description_en.trim() : "";
  const te = typeof body.description_te === "string" ? body.description_te.trim() : "";
  if (!en && !te) throw err(400, "description_en or description_te required", "description_required");
  if (en.length > 2000 || te.length > 2000) throw err(400, "description too long", "description_too_long");
  if (body.village_lgd !== undefined && body.village_lgd !== stored.village_lgd) throw err(403, "this pair records for its own village only", "outside_pair_village");
  const village = await getUnitAsync(stored.village_lgd, now);
  if (!village || village.level !== "village") throw err(400, "the pair's village is no longer valid", "invalid_village");

  const text = `${en}\n${te}`;
  const verdict = assessText(text, { knownNames: await placeNamesAsync(village, now) });
  const topic = mentionsPartyOrCandidate(text);
  const reasons = [...(verdict.verdict === "hold" ? verdict.reasons : []), ...(topic ? ["party_or_candidate_topic"] : [])];
  const held = reasons.length > 0;
  const draw = rng();

  const code = newReceiptCode();
  const issueId = randomUUID(), t = iso(now);
  // Caps, suspension and sampling are decided with the village's pairs locked, so records arriving together are counted one after another.
  const done = await issuesDb().tx(async (tx): Promise<{ sampled: boolean } | { refuse: HttpError }> => {
    const s = store(tx);
    await s.lockVillagePairs(stored.village_lgd);
    if ((await s.pair(stored.id, true))?.status !== "active") return { refuse: suspendedErr() };
    const dayAgo = iso(new Date(now.getTime() - 86_400_000));
    if ((await s.pairRecordsSince(stored.id, dayAgo)) >= cfg.pairDailyCap()) return { refuse: err(429, "this pair has reached its daily limit", "pair_daily_cap", { limit: cfg.pairDailyCap() }) };
    if ((await s.villageRecordsSince(stored.village_lgd, dayAgo)) >= cfg.villageDailyCap()) return { refuse: err(429, "this village has reached its daily limit for assisted records", "village_daily_cap", { limit: cfg.villageDailyCap() }) };
    const sampled = (await s.pairRecordTotal(stored.id)) < cfg.recheckNewPairN() || (await s.pairIsRisky(stored.id)) || draw < cfg.recheckSample();
    await s.insertIssue({ id: issueId, category: String(body.category), desc_en: en || null, desc_te: te || null, village_lgd: village.lgd, department: cat.department, moderation: held ? "held" : "ok", moderation_reason: held ? reasons.join(",") : null, sla_due: iso(new Date(now.getTime() + cat.slaHours * 3600_000)), at: t });
    await s.insertRecord({ issue_id: issueId, pair_id: stored.id, village_lgd: village.lgd, consent_by_a: actorPseudonym(a), consent_by_b: actorPseudonym(b), receipt_code_hash: receiptHash(code), recheck_state: sampled ? "queued" : "not_sampled", recheck_due: sampled ? iso(new Date(now.getTime() + cfg.recheckDays() * 86_400_000)) : null, at: t });
    if (!held) await new IssueCore(tx).addEvent(issueId, "reported", { status: "Reported", village_lgd: village.lgd, category: String(body.category), department: cat.department }, t);
    return { sampled };
  });
  if ("refuse" in done) throw done.refuse;
  const sampled = done.sampled;
  await auditAsync(a, held ? "assisted.record_held" : "assisted.record", `issue:${issueId}`, { pair: stored.id, village: village.lgd, partner: actorPseudonym(b), held, reasons: held ? reasons : undefined, sampled });
  return { id: issueId, channel: "assisted" as const, held, status: "Reported", receipt_code: code, receipt_note: "Shown once. Give it to the person on paper; it cannot be shown again.", recheck_queued: sampled, pair_id: stored.id };
}

// ---------- receipts (the person's only handle; no account, no phone) ----------
async function receiptRecord(code: unknown, ip: string, now: Date) {
  if (!(await rateAllowAsync("assist-receipt:" + ip, cfg.receiptAttemptsPerHour(), 3_600_000, now.getTime())) || !(await rateAllowAsync("assist-receipt:all", cfg.receiptAttemptsPerHour() * 40, 3_600_000, now.getTime()))) throw err(429, "too many attempts; try later", "rate_limited");
  const n = normaliseReceipt(code);
  if (n.length !== 12) throw err(404, "receipt not found", "receipt_not_found");
  const r = await store().recordByReceipt(receiptHash(n));
  if (!r) throw err(404, "receipt not found", "receipt_not_found");
  return r;
}

export async function receiptStatus(code: unknown, ip: string, now = clock.now()) {
  const r = await receiptRecord(code, ip, now);
  const i = (await store().issueSummary(r.issue_id))!;
  return {
    channel: "assisted" as const, deleted: !!r.deleted_at, state: r.deleted_at ? "deleted" : i.moderation === "ok" ? "published" : "held_for_review",
    category: r.deleted_at ? null : i.category, status: i.status, village_lgd: r.village_lgd, created_at: r.created_at, updated_at: i.updated_at, reported_for_review: !!r.flagged,
  };
}

/** Deletion by the person (paper receipt): the words are erased; the row stays as a stub so counts and the audit trail still add up. Idempotent. */
export async function deleteByReceipt(code: unknown, ip: string, now = clock.now()) {
  const r = await receiptRecord(code, ip, now);
  if (r.deleted_at) return { deleted: true, already: true };
  const erased = await issuesDb().tx((tx) => eraseRecord(tx, r.issue_id, now));
  if (erased) await auditErase("receipt", r.issue_id, r.pair_id, "receipt");
  return { deleted: true, already: !erased };
}

/** Erase the words of a record and keep a stub (counts, audit). Runs inside the caller's transaction; false when it was already deleted. The caller audits with auditErase. */
export async function eraseRecord(tx: Db, issueId: string, now: Date): Promise<boolean> {
  const s = store(tx), t = iso(now);
  if (!(await s.markDeleted(issueId, t))) return false;
  await s.eraseIssueWords(issueId, t);
  await new IssueCore(tx).addEvent(issueId, "taken_down", null, t);
  return true;
}
/** `via`: the paper receipt, or two-person approval for a lost receipt. */
export const auditErase = (actor: string, issueId: string, pairId: string, via: "receipt" | "approved_request") => auditAsync(actor, "assisted.delete", `issue:${issueId}`, { pair: pairId, via });

/** The person (or someone with the paper) reports that the record is wrong or was pushed on them: it goes to the front of the re-check queue and the pair is sampled in full. */
export async function reportMisuse(code: unknown, ip: string, now = clock.now()) {
  const r = await receiptRecord(code, ip, now);
  if (r.deleted_at) return { reported: true, already: true };
  await store().flag(r.issue_id, iso(new Date(now.getTime() + cfg.recheckDays() * 86_400_000)));
  await auditAsync("receipt", "assisted.flagged", `issue:${r.issue_id}`, { pair: r.pair_id });
  return { reported: true, already: !!r.flagged };
}

// ---------- reviewer re-check ----------
export async function recheckQueue(reviewer: string, limit = 50, now = clock.now()) {
  if (!(await hasRoleAsync(reviewer, "assist_reviewer"))) throw err(403, "reviewer role required", "role_required");
  const rows = await store().queue(500);
  const place = createPlaceResolverAsync(now);
  const out = [];
  for (const r of rows) {
    if (!(await roleReaches(reviewer, "assist_reviewer", r.village_lgd))) continue;
    const p = await pairById(r.pair_id);
    if (!p || isMember(p, reviewer)) continue; // never your own pair's records
    out.push({
      record_id: r.issue_id, pair_id: r.pair_id, village: (await place(r.village_lgd)).village, category: r.category, flagged: !!r.flagged,
      text_en: sanitizeDescription(r.desc_en), text_te: sanitizeDescription(r.desc_te), created_at: r.created_at, due_by: r.recheck_due, overdue: !!r.recheck_due && r.recheck_due < iso(now),
    });
    if (out.length >= Math.min(Math.max(limit, 1), 200)) break;
  }
  await auditPrivilegedReadAsync(reviewer, "assisted:recheck_queue", "reviewer reads the re-check queue");
  return { items: out };
}

export const OUTCOMES = ["confirmed", "not_confirmed", "unreachable"] as const;

export async function submitRecheck(reviewer: string, recordId: string, outcomeIn: unknown, noteIn: unknown, now = clock.now()) {
  const outcome = String(outcomeIn);
  if (!(OUTCOMES as readonly string[]).includes(outcome)) throw err(400, "outcome must be confirmed, not_confirmed or unreachable", "invalid_outcome", { outcomes: OUTCOMES });
  const rec = await store().record(recordId);
  if (!rec) throw err(404, "record not found", "not_found");
  if (!(await roleReaches(reviewer, "assist_reviewer", rec.village_lgd))) throw err(403, "you are not a reviewer for this village", "outside_scope");
  const pair = await pairById(rec.pair_id);
  if (pair && isMember(pair, reviewer)) throw err(403, "you cannot re-check your own pair's record", "own_record");
  const note = typeof noteIn === "string" ? (sanitizeDescription(noteIn, 200) ?? null) : null;
  const t = iso(now);
  const done = await issuesDb().tx(async (tx): Promise<{ suspended: { checked: number; not_confirmed: number } | null } | { refuse: HttpError }> => {
    const s = store(tx);
    await s.pair(rec.pair_id, true); // one outcome of a pair at a time, so the suspension rule sees every earlier one
    const cur = (await s.record(rec.issue_id, true))!;
    if (cur.deleted_at) return { refuse: err(410, "the person asked for this record to be deleted", "record_deleted") };
    if (cur.recheck_state !== "queued") return { refuse: err(409, `record is not waiting for a re-check (${cur.recheck_state})`, "not_queued") };
    await s.insertRecheck({ id: randomUUID(), record_id: rec.issue_id, reviewer_id: actorPseudonym(reviewer), outcome, note, at: t });
    await s.setRecheckState(rec.issue_id, outcome);
    if (outcome === "not_confirmed") await s.holdIssue(rec.issue_id, "assisted_not_confirmed", t); // leaves the public segment until a moderator rules
    return { suspended: await autoSuspend(tx, rec.pair_id, now) };
  });
  if ("refuse" in done) throw done.refuse;
  await auditAsync(reviewer, "assisted.recheck", `issue:${rec.issue_id}`, { pair: rec.pair_id, outcome });
  if (done.suspended) await auditAsync("system", "assisted.pair.auto_suspend", `pair:${rec.pair_id}`, { ...done.suspended, threshold: cfg.suspendThreshold() });
  return { record_id: rec.issue_id, outcome, pair_suspended: !!done.suspended };
}

/** Suspend the pair when its not_confirmed rate is above the threshold after enough checked records (counted from the last reinstatement). Runs inside the re-check transaction. */
async function autoSuspend(tx: Db, pairId: string, now: Date): Promise<{ checked: number; not_confirmed: number } | null> {
  const s = store(tx);
  const pair = await s.pair(pairId);
  if (!pair || pair.status !== "active") return null;
  const o = await s.outcomes(pairId, pair.reinstated_at);
  const notConfirmed = o.filter((x) => x === "not_confirmed").length, checked = notConfirmed + o.filter((x) => x === "confirmed").length;
  if (checked < cfg.suspendMinChecked() || notConfirmed / checked <= cfg.suspendThreshold()) return null;
  await s.suspendPair(pairId, "auto", `automatic: ${notConfirmed} of ${checked} checked records were not confirmed`, iso(now));
  return { checked, not_confirmed: notConfirmed };
}

// ---------- public segment ----------
export const SEGMENT_LABEL = { en: "Reported with assistance", te: "సహాయంతో నమోదు చేసినవి" } as const;

/**
 * The labelled segment. Newest first, never ranked, no support counts, never merged into the organic list. Only visible reports (moderation ok) of
 * records that were not deleted. The route answers 404 when the feature is off.
 */
export async function publicSegment(q: Record<string, unknown>, now = clock.now()) {
  const limit = Math.min(Math.max(Math.floor(Number(q.limit)) || 25, 1), 50);
  const rows = await store().segment({ village: typeof q.village === "string" && q.village ? q.village.slice(0, 64) : undefined, category: typeof q.category === "string" && q.category ? q.category.slice(0, 32) : undefined }, limit);
  const place = createPlaceResolverAsync(now);
  const items = [];
  for (const r of rows) {
    items.push({
      id: r.id, channel: "assisted" as const, category: r.category, department: r.department, status: r.status, village: (await place(r.village_lgd)).village,
      snippet: sanitizeDescription(r.desc_en ?? r.desc_te, 160), snippet_te: sanitizeDescription(r.desc_te, 160), created_at: r.created_at, updated_at: r.updated_at,
    });
  }
  return {
    segment: "assisted", label_en: SEGMENT_LABEL.en, label_te: SEGMENT_LABEL.te,
    note_en: "These reports were written down by two trained local volunteers, with the person present and agreeing. They are shown here on their own and are not counted with other reports.",
    note_te: "ఈ నివేదికలను శిక్షణ పొందిన ఇద్దరు స్థానిక వాలంటీర్లు, వ్యక్తి సమక్షంలో మరియు వారి అంగీకారంతో నమోదు చేశారు. వీటిని ఇతర నివేదికలతో కలిపి లెక్కించరు, ఇక్కడ విడిగా చూపుతారు.",
    items,
  };
}
