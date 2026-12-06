import { randomUUID } from "node:crypto";
import { audit, getDb, getKeys, getStore, hasRole, hasRoleAsync, listRolesDetailed, listRolesDetailedAsync, registerErasureHook, registerErasureHookAsync, registerErasureSubjects, registerErasureSubjectsAsync, registerMigration, registerStoreErasureHook, registerStoreErasureHookAsync } from "../core";
import { IdentityStore } from "../../data/repos/identity";
import { IssueErasure } from "../../data/repos/issueErasure";
import { actorPseudonym, linkPerson, pseudonymsOf, pseudonymsOfAsync, randomVillageReporters, reporterPseudonym } from "../core/pseudonyms";
import { rateAllowAsync } from "../identity/service";
import { identityDb, issuesDb } from "../core/asyncBridge";
import { OfficerRoles } from "../../data/repos/officerRole";
import { IssueSweep } from "../../data/repos/issueSweep";
import { IssueReads } from "../../data/repos/issueReads";
import { GeoStore } from "../../data/repos/geo";
import type { IssueRow } from "../../data/repos/issueCore";
import type { Db } from "../../data/types";
import { IssueCore } from "../../data/repos/issueCore";
import { ancestors, ancestorsAsync, ensureGeoAsync, getUnitAsync, villageConstituencies, villageConstituenciesAsync, type Unit } from "../geo/service";
import { assessText, needsReview } from "./moderation";
import { MediaError, claimMediaAsync, purgeExpiredMediaAsync, retentionPolicy, roundCoord } from "./media";
import { IssueMedia } from "../../data/repos/issueMedia";
import { CATEGORY_MAP } from "./categories";
import { callStore } from "../channels/callstore";
import { runExclusive } from "../../shared/lease";

export { assessText, needsReview };

/** The issues store (S-74): no persons.id; people appear as keyed pseudonyms (server/civic/core/pseudonyms.ts). */
const idb = () => getStore("issues");

registerMigration("issues_001", `
CREATE TABLE IF NOT EXISTS issue (
  id TEXT PRIMARY KEY, category TEXT NOT NULL, desc_en TEXT, desc_te TEXT, photo_ref TEXT,
  lat REAL, lon REAL, village_lgd TEXT NOT NULL, department TEXT NOT NULL,
  status TEXT NOT NULL, moderation TEXT NOT NULL DEFAULT 'ok',
  reporter_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  sla_due TEXT, esc_level INTEGER NOT NULL DEFAULT 0, jurisdiction_lgd TEXT,
  assigned_officer TEXT, resolved_at TEXT, confirm_deadline TEXT, confirm_basis TEXT
);
CREATE INDEX IF NOT EXISTS issue_village ON issue(village_lgd, category);
CREATE TABLE IF NOT EXISTS issue_me_too (
  issue_id TEXT NOT NULL, person_id TEXT NOT NULL, at TEXT NOT NULL, self INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (issue_id, person_id)
);
CREATE TABLE IF NOT EXISTS issue_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, issue_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT,
  village_lgd TEXT, category TEXT, department TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_sample (issue_id TEXT NOT NULL, person_id TEXT NOT NULL, vote TEXT, PRIMARY KEY (issue_id, person_id));
CREATE TABLE IF NOT EXISTS officer_rebuttal (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, officer_tag TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS issue_appeal (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, person_id TEXT NOT NULL, reason TEXT, status TEXT NOT NULL, at TEXT NOT NULL, decided_at TEXT);
`, "issues");

registerMigration("issues_002", `
ALTER TABLE issue ADD COLUMN moderation_reason TEXT;
ALTER TABLE issue ADD COLUMN voice_ref TEXT;
`, "issues");

registerMigration("issues_003", `
ALTER TABLE issue ADD COLUMN gps_enc TEXT;
ALTER TABLE issue ADD COLUMN gps_exact_until TEXT;
ALTER TABLE issue ADD COLUMN mod_escalated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE officer_rebuttal ADD COLUMN author_id TEXT;
CREATE TABLE IF NOT EXISTS moderation_action (
  id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, actor_id TEXT NOT NULL, decision TEXT NOT NULL, note TEXT, reasons TEXT, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS moderation_action_issue ON moderation_action(issue_id);
CREATE TABLE IF NOT EXISTS lexicon_change (
  id TEXT PRIMARY KEY, op TEXT NOT NULL, list TEXT NOT NULL, term TEXT NOT NULL, status TEXT NOT NULL, proposer_id TEXT NOT NULL,
  approvals TEXT NOT NULL DEFAULT '[]', rejected_by TEXT, note TEXT, created_at TEXT NOT NULL, decided_at TEXT, applied_version INTEGER
);
`, "issues");

// S-49 assisted participation: where a report came from. 'assisted' reports are written in the presence of the person by an enrolled pair,
// carry no reporter, and are kept out of every count, ranking, feed ordering and export (see server/civic/assisted and docs/ASSISTED_PARTICIPATION.md).
registerMigration("issues_004_channel", `
ALTER TABLE issue ADD COLUMN channel TEXT NOT NULL DEFAULT 'app';
CREATE INDEX IF NOT EXISTS issue_channel ON issue(channel);
`, "issues");

// officer_role is a role table keyed to persons, so it lives in the identity store (the issues store only ever sees pseudonyms).
registerMigration("issues_identity_001_officer_role", `
CREATE TABLE IF NOT EXISTS officer_role (
  person_id TEXT NOT NULL, role TEXT NOT NULL, department TEXT, jurisdiction_lgd TEXT, label TEXT,
  PRIMARY KEY (person_id, role)
);
`, "identity");

/** The nine canonical categories (see ./categories.ts, also served at GET /issues/categories). */
export const CATEGORIES: Record<string, { department: string; slaHours: number }> = CATEGORY_MAP;

export const MIN_CELL = 30;
export const ME_TOO_PER_DAY = Number(process.env.CIVIC_ME_TOO_PER_DAY ?? 5);
export const CONFIRM_WINDOW_HOURS = 72;
export const SAMPLE_SIZE = 5;
export const DEDUPE_METERS = 300;
export const gpsExactDays = () => Number(process.env.CIVIC_GPS_EXACT_DAYS || retentionPolicy().gps_exact_days);

/** Injectable clock (tests move time forward). */
export const clock = { now: (): Date => new Date() };
const iso = (d: Date) => d.toISOString();
const addHours = (d: Date, h: number) => new Date(d.getTime() + h * 3600_000);

export class HttpError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

// ---------- roles ----------
// Officers carry a department, which core roles do not, so the local claim table (Phase 1 stub, to be replaced by verified
// government onboarding) stays for officers and moderators. Roles granted through core (grantRole/hasRole/listRoles, admin-audited)
// are honoured too: a core "moderator" may moderate; a core "officer" acts for any department within its jurisdiction scope
// (unscoped = everywhere; a scope is an LGD code that covers its descendants and, for constituencies, its villages).
export function grantRole(personId: string, role: "officer" | "moderator", department: string | null, jurisdictionLgd: string | null, label?: string): void {
  getDb().prepare("INSERT OR REPLACE INTO officer_role VALUES (?,?,?,?,?)").run(personId, role, department, jurisdictionLgd, label ?? `${department ?? "any"}@${jurisdictionLgd ?? "any"}`);
}
export interface Role { role: string; department: string | null; jurisdiction_lgd: string | null; label: string }
export function roleOf(personId: string, role: string, scopeUnit?: string): Role | null {
  const local = (getDb().prepare("SELECT * FROM officer_role WHERE person_id=? AND role=?").get(personId, role) as unknown as Role | undefined) ?? null;
  if (local) return local;
  if (role !== "officer" && role !== "moderator") return null;
  try {
    if (!hasRole(personId, role)) return null;
    // a core grant carries its department (S-141: verified officers are granted one); an unscoped grant (no department) acts for any
    const grants = listRolesDetailed(personId).filter(r => r.role === role);
    const pick = scopeUnit ? grants.find(g => !g.jurisdiction || inUnit(scopeUnit, g.jurisdiction)) ?? grants[0] : grants[0];
    return { role, department: pick?.department ?? null, jurisdiction_lgd: pick?.jurisdiction ?? null, label: `${role}@${pick?.jurisdiction ?? "any"}` };
  } catch { return null; } // core roles table not migrated
}
/** Is the village inside the unit: the unit is the village itself, an administrative ancestor, or a constituency it belongs to? */
export function inUnit(village: string, unit: string, now?: Date): boolean {
  return ancestors(village, now).some(u => u.lgd === unit) || villageConstituencies(village, now).some(u => u.lgd === unit);
}

/*
 * The same on the async data layer (S-251). officer_role is in the identity store, geography in the issues store: two separate reads.
 * `db` is an issues-store transaction handle when called inside one.
 */
export async function grantRoleAsync(personId: string, role: "officer" | "moderator", department: string | null, jurisdictionLgd: string | null, label?: string): Promise<void> {
  await new OfficerRoles(identityDb()).put({ person_id: personId, role, department, jurisdiction_lgd: jurisdictionLgd, label: label ?? `${department ?? "any"}@${jurisdictionLgd ?? "any"}` });
}
export async function inUnitAsync(village: string, unit: string, now?: Date, db?: Db): Promise<boolean> {
  return (await ancestorsAsync(village, now, db)).some(u => u.lgd === unit) || (await villageConstituenciesAsync(village, now, db)).some(u => u.lgd === unit);
}
export async function roleOfAsync(personId: string, role: string, scopeUnit?: string): Promise<Role | null> {
  const local = await new OfficerRoles(identityDb()).get(personId, role);
  if (local) return local;
  if (role !== "officer" && role !== "moderator") return null;
  try {
    if (!(await hasRoleAsync(personId, role))) return null;
    const grants = (await listRolesDetailedAsync(personId)).filter(r => r.role === role);
    let pick: (typeof grants)[number] | undefined;
    if (scopeUnit) for (const g of grants) if (!g.jurisdiction || await inUnitAsync(scopeUnit, g.jurisdiction)) { pick = g; break; }
    pick ??= grants[0];
    return { role, department: pick?.department ?? null, jurisdiction_lgd: pick?.jurisdiction ?? null, label: `${role}@${pick?.jurisdiction ?? "any"}` };
  } catch { return null; } // core roles table not migrated
}
async function coversAsync(r: Role, village: string): Promise<boolean> { return !r.jurisdiction_lgd || inUnitAsync(village, r.jurisdiction_lgd); }

/**
 * Escalation chain, lowest first: village -> mandal -> district -> constituency liaison -> state.
 * The constituency is the village's current constituency (if a village is split across two, the lowest LGD code is used);
 * villages with no constituency link skip that step.
 */
export async function escalationChain(village: string, now?: Date): Promise<Unit[]> {
  const admin = await ancestorsAsync(village, now);
  const cons = (await villageConstituenciesAsync(village, now)).sort((a, b) => a.lgd.localeCompare(b.lgd))[0];
  if (!cons) return admin;
  const d = admin.findIndex(u => u.level === "district");
  const at = d === -1 ? admin.length : d + 1;
  return [...admin.slice(0, at), cons, ...admin.slice(at)];
}

// ---------- moderation: see ./moderation.ts (layered rules, hold-for-review default) ----------
export async function placeNamesAsync(village: Unit, now: Date): Promise<string[]> {
  const names = (await ancestorsAsync(village.lgd, now)).flatMap(u => [u.name_en, u.name_te ?? ""]);
  for (const h of await new GeoStore(issuesDb()).hamletNames(village.lgd)) names.push(h.name_en, h.name_te ?? "");
  return names.filter(Boolean);
}
export function placeNames(village: Unit, now: Date): string[] {
  const names = ancestors(village.lgd, now).flatMap(u => [u.name_en, u.name_te ?? ""]);
  const hamlets = idb().prepare("SELECT name_en, name_te FROM hamlet WHERE village_lgd=?").all(village.lgd) as { name_en: string; name_te: string | null }[];
  for (const h of hamlets) names.push(h.name_en, h.name_te ?? "");
  return names.filter(Boolean);
}

// ---------- reporting ----------
export interface ReportInput { category?: string; description_en?: string; description_te?: string; photo_ref?: string; voice_ref?: string; lat?: number; lon?: number; village_lgd?: string }
const tokens = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? ([] as string[])).filter(t => t.length > 1));
const jaccard = (a: Set<string>, b: Set<string>) => { if (!a.size || !b.size) return 0; let i = 0; for (const t of a) if (b.has(t)) i++; return i / (a.size + b.size - i); };
function meters(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** A step that can be refused returns its refusal instead of throwing inside a transaction: MySQL wraps what a transaction throws, and nothing was written before the refusal. */
type Out<T> = { ok: T } | { err: HttpError };
const bad = (status: number, message: string, extra?: Record<string, unknown>): { err: HttpError } => ({ err: new HttpError(status, message, extra) });
const settle = <T>(o: Out<T>): T => { if ("err" in o) throw o.err; return o.ok; };
const core = (db = issuesDb()) => new IssueCore(db);
const OPEN = ["Reported", "Verified", "Assigned", "InProgress", "Reopened"];

export async function reportIssue(personId: string, b: ReportInput, now = clock.now()) {
  await ensureGeoAsync();
  const cat = CATEGORIES[String(b.category)];
  if (!cat) throw new HttpError(400, "unknown category", { categories: Object.keys(CATEGORIES) });
  const en = typeof b.description_en === "string" ? b.description_en.trim() : "";
  const te = typeof b.description_te === "string" ? b.description_te.trim() : "";
  if (!en && !te) throw new HttpError(400, "description_en or description_te required");
  if (en.length > 2000 || te.length > 2000) throw new HttpError(400, "description too long");
  const v = typeof b.village_lgd === "string" ? await getUnitAsync(b.village_lgd, now) : null;
  if (!v || v.level !== "village") throw new HttpError(400, "village_lgd must be a valid village (use /geo/search)");
  let lat: number | null = null, lon: number | null = null;
  if (b.lat !== undefined || b.lon !== undefined) {
    if (typeof b.lat !== "number" || typeof b.lon !== "number" || Math.abs(b.lat) > 90 || Math.abs(b.lon) > 180) throw new HttpError(400, "invalid GPS");
    lat = b.lat; lon = b.lon;
  }
  // photo_ref / voice_ref: "media:<id>" from POST /issues/media (owned by the reporter), or a legacy opaque key (e.g. IVR audio key)
  const refOf = async (v: unknown, kind: "photo" | "voice") => {
    if (v === undefined) return { media: null as string | null, key: null as string | null };
    if (typeof v !== "string") throw new HttpError(400, `invalid ${kind}_ref`);
    if (v.startsWith("media:")) {
      try { return { media: (await claimMediaAsync(v, personId, kind)) as string | null, key: v as string | null }; }
      catch (e) { if (e instanceof MediaError) throw new HttpError(e.status, e.message); throw e; }
    }
    if (!/^[\w\-./]{1,200}$/.test(v)) throw new HttpError(400, `invalid ${kind}_ref`);
    return { media: null as string | null, key: v as string | null };
  };
  const ph = await refOf(b.photo_ref, "photo"), vo = await refOf(b.voice_ref, "voice");

  // dedupe against open, visible issues in the same village and category
  const text = tokens(`${en} ${te}`);
  const cands = await core().openCandidates(v.lgd, b.category!);
  for (const c of cands) {
    const near = lat !== null && c.lat !== null && c.lon !== null && meters({ lat, lon: lon! }, { lat: c.lat, lon: c.lon }) <= DEDUPE_METERS;
    const similar = jaccard(text, tokens(`${c.desc_en ?? ""} ${c.desc_te ?? ""}`)) >= 0.5;
    if (near || similar) {
      const m = await meTooCore(c.id, personId, now, true);
      return { id: c.id, merged: true as const, me_too_counted: m.counted, support: m.support };
    }
  }

  const verdict = assessText(`${en}\n${te}`, { knownNames: await placeNamesAsync(v, now) });
  const held = verdict.verdict === "hold";
  const id = randomUUID();
  const t = iso(now);
  const me = reporterPseudonym(id, personId); // the issues store never sees the person id
  // S-147: public coordinates are rounded (~111 m); the exact point is kept encrypted, internal, and expires
  const gps = lat !== null && lon !== null;
  // The issue, the reporter's own support row, the first event and the uploads go in together or not at all.
  let taken: "photo" | "voice" | null = null; // set when another report attached the same upload first
  await issuesDb().tx(async (tx) => {
    const c = core(tx), uploads = new IssueMedia(tx);
    taken = null;
    for (const [kind, m] of [["photo", ph.media], ["voice", vo.media]] as const) {
      if (m && !(await uploads.attachIfFree(m, id))) { taken = kind; throw new Error("upload already attached"); }
    }
    await c.insert({
      id, category: b.category!, desc_en: en || null, desc_te: te || null, photo_ref: ph.key, voice_ref: vo.key,
      lat: gps ? roundCoord(lat!) : null, lon: gps ? roundCoord(lon!) : null, village_lgd: v.lgd, department: cat.department,
      moderation: held ? "held" : "ok", moderation_reason: held ? verdict.reasons.join(",") : null, reporter_id: me, created_at: t, sla_due: iso(addHours(now, cat.slaHours)),
      gps_enc: gps ? getKeys().encrypt("issue-gps", JSON.stringify({ lat, lon })) : null, gps_exact_until: gps ? iso(addHours(now, gpsExactDays() * 24)) : null,
    });
    await c.addMeToo(id, me, t, 1);
    if (!held) await c.addEvent(id, "reported", { status: "Reported", village_lgd: v.lgd, category: b.category, department: cat.department }, t);
  }, { retries: 1 }).catch((e) => { if (taken) throw new HttpError(400, `invalid ${taken} reference`); throw e; });
  linkPerson(personId, "issue", id, v.lgd, now); // identity store: encrypted way back (my issues, erasure, neighbour sampling)
  audit(personId, held ? "issue.report_held" : "issue.report", `issue:${id}`, { category: b.category, village: v.lgd, held, reasons: held ? verdict.reasons : undefined });
  return { id, merged: false as const, held, status: "Reported" };
}

async function meTooCore(issueId: string, personId: string, now: Date, viaDedupe = false) {
  const c = core();
  const me = reporterPseudonym(issueId, personId);
  if (await c.hasMeToo(issueId, me)) return { counted: false, support: await c.support(issueId) };
  // The per-person daily cap is counted in the identity store (the issues store cannot tell two issues' supporters are one person).
  const dayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (!(await rateAllowAsync("metoo:" + personId, ME_TOO_PER_DAY, Math.max(1, now.getTime() - dayStartMs), now.getTime()))) {
    if (viaDedupe) return { counted: false, support: await c.support(issueId) };
    throw new HttpError(429, "daily me-too limit reached", { limit: ME_TOO_PER_DAY });
  }
  // two taps at once count once: the second hits the primary key
  if (!(await c.addMeToo(issueId, me, iso(now), 0))) return { counted: false, support: await c.support(issueId) };
  linkPerson(personId, "issue", issueId, null, now);
  audit(personId, "issue.me_too", `issue:${issueId}`);
  return { counted: true, support: await c.support(issueId) };
}

export async function meToo(issueId: string, personId: string, now = clock.now()) {
  const i = await core().get(issueId);
  if (!i || i.moderation !== "ok") throw new HttpError(404, "issue not found");
  if (i.channel === "assisted") throw new HttpError(409, "support counts are not kept for reports made with assistance", { code: "assisted_no_me_too" });
  return meTooCore(issueId, personId, now);
}

// ---------- workflow ----------
const NEXT: Record<string, string[]> = {
  Reported: ["Verified"], Verified: ["Assigned"], Assigned: ["InProgress", "Resolved"], InProgress: ["Resolved"], Reopened: ["Assigned"],
};
export interface TransitionInput { to?: string; action?: string; department?: string; note?: string }

/** `reporter` is the reporter's pseudonym for this issue. Supporters are drawn from the issue's own pseudonyms; the village fallback asks the identity store's link ledger. */
async function sampleNeighbours(c: IssueCore, issueId: string, village: string, reporter: string) {
  const ids = new Set<string>(await c.randomSupporters(issueId, reporter, SAMPLE_SIZE));
  if (ids.size < SAMPLE_SIZE) {
    for (const person of randomVillageReporters(village, SAMPLE_SIZE * 4)) {
      if (ids.size >= SAMPLE_SIZE) break;
      const ps = reporterPseudonym(issueId, person);
      if (ps === reporter || ids.has(ps)) continue;
      linkPerson(person, "issue", issueId); // so account erasure also reaches this sample row
      ids.add(ps);
    }
  }
  for (const p of ids) await c.addSample(issueId, p);
}

async function setStatus(c: IssueCore, i: { id: string; village_lgd: string; category: string; department: string }, to: string, now: Date, extra: Record<string, string | number | null> = {}) {
  await c.update(i.id, { status: to, updated_at: iso(now), ...extra });
  await c.addEvent(i.id, "status", { status: to, village_lgd: i.village_lgd, category: i.category, department: i.department }, iso(now));
}

/** One transaction holds the issue row, so two officers (or an officer and a sweep) cannot both act on the same state. */
export async function transition(issueId: string, actor: string, b: TransitionInput, now = clock.now()) {
  // An issue never changes village, so the role and its reach can be worked out before the row is locked; status and department are checked under the lock.
  const seen = await core().get(issueId);
  const role = seen ? await roleOfAsync(actor, "officer", seen.village_lgd) : null;
  const reaches = !!seen && !!role && await coversAsync(role, seen.village_lgd);
  const out = await issuesDb().tx(async (tx): Promise<Out<{ res: { id: string; status: string; department?: string; confirm_deadline?: string | null }; audit: [string, Record<string, unknown>] }>> => {
    const c = core(tx);
    const i = await c.get(issueId, true);
    if (!i) return bad(404, "issue not found");
    if (i.moderation !== "ok") return bad(409, "issue is under moderation");
    const r = role;
    if (!r) return bad(403, "officer role required");
    if (!reaches) return bad(403, "outside your jurisdiction", { hint: "out_of_jurisdiction" });

    if (b.action === "out_of_jurisdiction") {
      const dep = Object.values(CATEGORIES).find(x => x.department === b.department)?.department;
      if (!dep) return bad(400, "department required (known department name)", { departments: [...new Set(Object.values(CATEGORIES).map(x => x.department))] });
      if (!OPEN.includes(i.status)) return bad(409, "issue not open");
      await c.update(i.id, { department: dep, status: "Verified", assigned_officer: null, updated_at: iso(now), jurisdiction_lgd: i.village_lgd, esc_level: 0, sla_due: iso(addHours(now, CATEGORIES[i.category].slaHours)) });
      await c.addEvent(i.id, "rerouted", { status: "Verified", village_lgd: i.village_lgd, category: i.category, department: dep }, iso(now));
      return { ok: { res: { id: i.id, status: "Verified", department: dep }, audit: ["issue.reroute", { from: i.department, to: dep }] } };
    }

    const to = String(b.to);
    if (!NEXT[i.status]?.includes(to)) return bad(409, `cannot move ${i.status} to ${to}`, { allowed: NEXT[i.status] ?? [] });
    if (r.department && r.department !== i.department) return bad(403, "outside your department", { hint: "out_of_jurisdiction" });
    const extra: Record<string, string | number | null> = {};
    if (to === "Assigned" || (to === "InProgress" && !i.assigned_officer)) extra.assigned_officer = r.label;
    if (to === "Resolved") {
      extra.resolved_at = iso(now);
      extra.confirm_deadline = iso(addHours(now, CONFIRM_WINDOW_HOURS));
      await sampleNeighbours(c, i.id, i.village_lgd, i.reporter_id);
    }
    if (to === "Assigned" && i.status === "Reopened") extra.sla_due = iso(addHours(now, CATEGORIES[i.category].slaHours));
    await setStatus(c, i, to, now, extra);
    return { ok: { res: { id: i.id, status: to, confirm_deadline: (extra.confirm_deadline as string | undefined) ?? null }, audit: ["issue.transition", { from: i.status, to }] } };
  }, { retries: 1 });
  const done = settle(out);
  audit(actor, done.audit[0], `issue:${issueId}`, done.audit[1]);
  return done.res;
}

/** Reporter (decisive) or a sampled neighbour (counted at the deadline) votes on a Resolved issue. */
export async function confirm(issueId: string, personId: string, vote: string, now = clock.now()) {
  if (vote !== "confirm" && vote !== "reopen") throw new HttpError(400, "vote must be confirm or reopen");
  const out = await issuesDb().tx(async (tx): Promise<Out<{ res: { status: string; basis?: string; recorded?: boolean }; basis: string }>> => {
    const c = core(tx);
    const i = await c.get(issueId, true);
    if (!i) return bad(404, "issue not found");
    if (i.status !== "Resolved") return bad(409, "issue is not awaiting confirmation");
    if (now.toISOString() > String(i.confirm_deadline)) return bad(409, "confirmation window closed");
    const me = reporterPseudonym(i.id, personId);
    if (me === i.reporter_id) {
      if (vote === "confirm") await setStatus(c, i, "Confirmed", now, { confirm_basis: "reporter" });
      else await setStatus(c, i, "Reopened", now, { sla_due: iso(addHours(now, CATEGORIES[i.category].slaHours)), confirm_basis: null });
      return { ok: { res: { status: vote === "confirm" ? "Confirmed" : "Reopened", basis: "reporter" }, basis: "reporter" } };
    }
    if (!(await c.vote(i.id, me, vote))) return bad(403, "not sampled for this confirmation");
    return { ok: { res: { status: "Resolved", recorded: true }, basis: "neighbour" } };
  }, { retries: 1 });
  const done = settle(out);
  audit(personId, "issue.confirmation", `issue:${issueId}`, { vote, basis: done.basis });
  return done.res;
}

/** Periodic job: close confirmation windows and escalate overdue issues. Returns what changed. */
export async function sweep(now = clock.now()) {
  const steps = new IssueSweep(issuesDb());
  const out = { confirmed: [] as string[], reopened: [] as string[], escalated: [] as string[], mediaPurged: 0 };
  const t = iso(now);
  const nextDue = (i: IssueRow) => iso(addHours(now, CATEGORIES[i.category].slaHours));
  for (const i of await steps.dueConfirmations(t)) {
    const done = await steps.closeConfirmation(i.id, t, nextDue(i));
    if (!done) continue;
    audit("system", "issue.confirmation_closed", `issue:${i.id}`, { result: done.result, basis: done.basis });
    (done.result === "Reopened" ? out.reopened : out.confirmed).push(i.id);
  }
  for (const i of await steps.overdue(t)) {
    const chain = await escalationChain(i.village_lgd, now);
    const level = Math.min(i.esc_level + 1, chain.length - 1);
    const moved = await steps.escalate(i.id, t, { fromLevel: i.esc_level, level, jurisdiction: chain[level]?.lgd ?? i.village_lgd, slaDue: nextDue(i) });
    if (!moved || level === i.esc_level) continue; // already at the top: only the timer was re-armed
    audit("system", "issue.escalate", `issue:${i.id}`, { to_level: chain[level].level, unit: chain[level].lgd });
    out.escalated.push(i.id);
  }
  out.mediaPurged = await purgeExpiredMediaAsync(now);
  try { await callStore.prune(Date.now()); } catch { /* call-state table not available */ }
  await steps.purgeExactGps(t);
  return out;
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sweeping = false;
/** Start the periodic sweep (SLA escalation and confirmation windows). Idempotent; a no-op when NODE_ENV=test or CIVIC_SWEEP=0. Returns true if a timer is running. */
export function startIssueSweeper(intervalMs = Number(process.env.CIVIC_SWEEP_INTERVAL_MS) || 10 * 60_000): boolean {
  if (process.env.NODE_ENV === "test" || process.env.CIVIC_SWEEP === "0") return false;
  if (sweepTimer) return true;
  const every = Math.max(1000, intervalMs);
  sweepTimer = setInterval(() => {
    if (sweeping) return; // the previous sweep has not finished
    sweeping = true;
    // with several servers only the holder of the "sweep" lease sweeps (S-266); a single server simply sweeps
    runExclusive("sweep", { intervalMs: every }, () => sweep())
      .catch((e) => console.error("[civic] issue sweep failed:", (e as Error).message))
      .finally(() => { sweeping = false; });
  }, every);
  sweepTimer.unref();
  return true;
}
export function stopIssueSweeper(): void { if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } sweeping = false; }
export const isIssueSweeperRunning = () => sweepTimer !== null;

// ---------- moderation ----------
export async function appeal(issueId: string, personId: string, reason: string | undefined, now = clock.now()) {
  const c = core();
  const i = await c.get(issueId);
  if (!i) throw new HttpError(404, "issue not found");
  const me = reporterPseudonym(issueId, personId);
  if (i.reporter_id !== me || i.moderation === "ok") throw new HttpError(404, "no moderated issue of yours with that id");
  if (await c.pendingAppeal(issueId)) throw new HttpError(409, "appeal already pending");
  const id = randomUUID();
  await c.insertAppeal({ id, issue_id: issueId, person_id: me, reason: (reason ?? "").slice(0, 1000), at: iso(now) });
  audit(personId, "issue.appeal", `issue:${issueId}`, { appeal: id });
  return { appeal_id: id, status: "pending" };
}

const DECISION_ALIAS: Record<string, string> = { approve: "release", reject: "takedown" };
export const isModeratorAsync = async (actor: string): Promise<boolean> => !!(await roleOfAsync(actor, "moderator")) || safeHasRole(actor, "admin");
async function safeHasRole(actor: string, role: "admin"): Promise<boolean> { try { return await hasRoleAsync(actor, role); } catch { return false; } }

/** Moderator decision on a held or taken-down issue. approve=release, reject=takedown, escalate hands it to an admin. Every call is audited and recorded for the curation metrics. */
export async function moderate(issueId: string, actor: string, rawDecision: string, now = clock.now(), note?: string) {
  if (!(await isModeratorAsync(actor))) throw new HttpError(403, "moderator role required");
  const decision = DECISION_ALIAS[rawDecision] ?? rawDecision;
  const isAdmin = await safeHasRole(actor, "admin");
  const out = await issuesDb().tx(async (tx): Promise<Out<{ res: { id: string; decision: string }; audit: [string, Record<string, unknown> | undefined] }>> => {
    const c = core(tx);
    const i = await c.get(issueId, true);
    if (!i) return bad(404, "issue not found");
    if (i.mod_escalated && !isAdmin && decision !== "escalate") return bad(403, "escalated to an admin", { hint: "admin_required" });
    const record = () => c.recordModeration({
      id: randomUUID(), issue_id: i.id, actor_id: actorPseudonym(actor),
      decision: rawDecision === "approve" || decision === "release" ? "approve" : rawDecision === "reject" || decision === "takedown" ? "reject" : decision,
      note: (note ?? "").slice(0, 500) || null, reasons: i.moderation_reason ?? null, at: iso(now),
    });
    let log: [string, Record<string, unknown> | undefined];
    if (decision === "escalate") {
      if (i.moderation === "ok") return bad(409, "already visible");
      await c.update(i.id, { mod_escalated: 1, updated_at: iso(now) });
      await record();
      return { ok: { res: { id: i.id, decision: "escalate" }, audit: ["issue.moderation_escalate", undefined] } };
    }
    if (decision === "release") {
      if (i.moderation === "ok") return bad(409, "already visible");
      await c.update(i.id, { moderation: "ok", updated_at: iso(now) });
      await c.addEvent(i.id, "reported", { status: i.status, village_lgd: i.village_lgd, category: i.category, department: i.department }, iso(now));
      log = ["issue.release", undefined];
    } else if (decision === "takedown") {
      await c.update(i.id, { moderation: "taken_down", updated_at: iso(now) });
      await c.addEvent(i.id, "taken_down", null, iso(now));
      log = ["issue.takedown", { previous: i.moderation }];
    } else if (decision !== "uphold") return bad(400, "decision must be approve, reject, escalate, release, takedown or uphold");
    else log = ["issue.uphold", undefined];
    await record();
    await c.closeAppeals(i.id, decision, iso(now));
    return { ok: { res: { id: i.id, decision }, audit: log } };
  }, { retries: 1 });
  const done = settle(out);
  audit(actor, done.audit[0], `issue:${issueId}`, done.audit[1]);
  return done.res;
}

// ---------- officer rebuttal ----------
export async function rebuttal(issueId: string, actor: string, text: string, now = clock.now()) {
  const c = core();
  const i = await c.get(issueId);
  if (!i) throw new HttpError(404, "issue not found");
  const r = await roleOfAsync(actor, "officer", i.village_lgd);
  if (!r || !(await coversAsync(r, i.village_lgd))) throw new HttpError(403, "officer role covering this village required");
  if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new HttpError(400, "text required (max 2000 chars)");
  const id = randomUUID();
  await c.insertRebuttal({ id, issue_id: i.id, officer_tag: i.assigned_officer ?? r.label, text: text.trim(), at: iso(now), author_id: actorPseudonym(actor) });
  audit(actor, "issue.rebuttal", `issue:${i.id}`, { id });
  return { id };
}

// ---------- public outputs ----------
export async function feed(since = 0, limit = 200) {
  const rows = await new IssueReads(issuesDb()).feed(since, Math.min(Math.max(limit, 1), 500));
  return { events: rows, next: rows.length ? rows[rows.length - 1].seq : since };
}

interface Cell { unit_lgd: string; unit_level: string; unit_name: string; department: string; total: number; resolved: number; open: number; resolution_rate: number; median_response_hours: number | null; includes_rolled_up: boolean }
const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10; };
function summarise(items: any[]) {
  const resolved = items.filter(i => i.status === "Confirmed" && i.confirm_basis !== "lapsed_unverified");
  const hrs = items.filter(i => i.resolved_at).map(i => (Date.parse(i.resolved_at) - Date.parse(i.created_at)) / 3600_000);
  return {
    total: items.length, resolved: resolved.length, open: items.filter(i => OPEN.includes(i.status)).length,
    resolution_rate: Math.round((resolved.length / items.length) * 100) / 100, median_response_hours: median(hrs),
  };
}
/** Visible issues for counts and department metrics: assisted reports are never part of any figure (S-49). */
const visible = (): Promise<any[]> => new IssueReads(issuesDb()).visible();

/** Department-level metrics. Cells under MIN_CELL are never shown: they roll up to the parent unit; if the state is still too small the cell is masked. */
export async function departmentMetrics(now = clock.now()) {
  const byDept = new Map<string, any[]>();
  const chains = new Map<string, Unit[]>();
  for (const i of await visible()) {
    (byDept.get(i.department) ?? byDept.set(i.department, []).get(i.department)!).push(i);
    if (!chains.has(i.village_lgd)) chains.set(i.village_lgd, await ancestorsAsync(i.village_lgd, now));
  }
  const cells: Cell[] = [];
  const masked: { department: string; reason: string }[] = [];
  const levels = ["village", "mandal", "district", "state"];
  for (const [department, items] of byDept) {
    let carry: any[] = [];
    const chainOf = (v: string) => chains.get(v)!;
    for (const lvl of levels) {
      const groups = new Map<string, { name: string; items: any[]; rolled: boolean }>();
      const place = (i: any, rolled: boolean) => {
        const u = chainOf(i.village_lgd).find(x => x.level === lvl);
        if (!u) return;
        const g = groups.get(u.lgd) ?? { name: u.name_en, items: [], rolled: false };
        g.items.push(i); g.rolled ||= rolled; groups.set(u.lgd, g);
      };
      const base = lvl === "village" ? items : [];
      base.forEach(i => place(i, false));
      carry.forEach(i => place(i, true));
      carry = [];
      for (const [lgd, g] of groups) {
        if (g.items.length >= MIN_CELL) cells.push({ unit_lgd: lgd, unit_level: lvl, unit_name: g.name, department, ...summarise(g.items), includes_rolled_up: g.rolled });
        else if (lvl === "state") masked.push({ department, reason: `fewer than ${MIN_CELL} reports` });
        else carry.push(...g.items);
      }
    }
  }
  return { level: "department", min_cell: MIN_CELL, cells, masked };
}

export async function officerMetrics(actor: string, jurisdiction: string, now = clock.now()) {
  const r = await roleOfAsync(actor, "officer", jurisdiction);
  if (!r) throw new HttpError(403, "officer role required");
  if (!jurisdiction) throw new HttpError(400, "jurisdiction (LGD code) required for officer-level metrics");
  const unit = await getUnitAsync(jurisdiction, now);
  if (!unit) throw new HttpError(404, "unknown jurisdiction");
  if (r.jurisdiction_lgd && !(await ancestorsAsync(jurisdiction, now)).some(u => u.lgd === r.jurisdiction_lgd)) throw new HttpError(403, "jurisdiction not within your role");
  const reach = new Map<string, boolean>();
  const inJur: IssueRow[] = [];
  for (const i of await visible() as IssueRow[]) {
    if (!i.assigned_officer) continue;
    if (!reach.has(i.village_lgd)) reach.set(i.village_lgd, await inUnitAsync(i.village_lgd, jurisdiction, now));
    if (reach.get(i.village_lgd)) inJur.push(i);
  }
  const reads = new IssueReads(issuesDb());
  const officers = [];
  for (const tag of new Set(inJur.map(i => i.assigned_officer as string))) {
    const items = inJur.filter(i => i.assigned_officer === tag);
    const reb = await reads.rebuttalsByTag(tag);
    const base = { officer_tag: tag, jurisdiction: { lgd: unit.lgd, level: unit.level, name: unit.name_en }, rebuttals: reb, rebuttal_field: "open" };
    officers.push(items.length >= MIN_CELL ? { ...base, masked: false as const, ...summarise(items) } : { ...base, masked: true as const, note: `fewer than ${MIN_CELL} reports` });
  }
  return { level: "officer", jurisdiction: unit.lgd, officers };
}

// ---------- S-143 / S-74: erasure completeness ----------
// Account deletion (identity deleteAccount) must leave no person id, phone hash or personal link in ANY store. The issues store holds only
// keyed pseudonyms, so its hooks receive the person's pseudonyms (collected from the identity link ledger BEFORE it is wiped) and run after
// the identity transaction commits, from the erasure outbox (idempotent; retried by the retryErasureOutbox job). Issues are a public
// record, so the issue row stays but loses its reporter link and the exact GPS point; support counts survive through pseudonymised rows.
// issue_media registers its own hook in ./media. The IVR call-state hook lives in channels. officer_role (identity store) is erased by the
// identity hook below.
const erasedTag = () => "erased:" + randomUUID().replace(/-/g, "").slice(0, 16);
const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");
/** Run `fn` over chunks of at most 500 pseudonyms (SQLite variable limit). */
const chunks = (subjects: string[], fn: (c: string[]) => void) => { for (let i = 0; i < subjects.length; i += 500) fn(subjects.slice(i, i + 500)); };

registerErasureSubjects("issues", (personId) => pseudonymsOf(personId));
registerErasureHook("issues.links", (personId) => { getDb().prepare("DELETE FROM issue_links WHERE person_id=?").run(personId); }); // identity store: the encrypted way back
registerStoreErasureHook("issues", "issues.reporter", (subjects) => chunks(subjects, (c) => {
  idb().prepare(`UPDATE issue SET reporter_id='erased', gps_enc=NULL, gps_exact_until=NULL WHERE reporter_id IN (${inList(c.length)})`).run(...c);
}));
registerStoreErasureHook("issues", "issues.me_too", (subjects) => {
  const d = idb();
  chunks(subjects, (c) => {
    for (const r of d.prepare(`SELECT issue_id, person_id FROM issue_me_too WHERE person_id IN (${inList(c.length)})`).all(...c) as { issue_id: string; person_id: string }[])
      d.prepare("UPDATE issue_me_too SET person_id=?, self=0 WHERE issue_id=? AND person_id=?").run(erasedTag(), r.issue_id, r.person_id);
  });
});
registerStoreErasureHook("issues", "issues.samples", (subjects) => chunks(subjects, (c) => { idb().prepare(`DELETE FROM issue_sample WHERE person_id IN (${inList(c.length)})`).run(...c); }));
registerStoreErasureHook("issues", "issues.appeals", (subjects) => chunks(subjects, (c) => {
  idb().prepare(`UPDATE issue_appeal SET person_id='erased', reason=NULL WHERE person_id IN (${inList(c.length)})`).run(...c);
}));
registerErasureHook("issues.officer", (personId) => { getDb().prepare("DELETE FROM officer_role WHERE person_id=?").run(personId); });
registerStoreErasureHook("issues", "issues.officer_rebuttal", (subjects) => chunks(subjects, (c) => {
  idb().prepare(`UPDATE officer_rebuttal SET author_id=NULL WHERE author_id IN (${inList(c.length)})`).run(...c);
}));
registerStoreErasureHook("issues", "issues.moderation", (subjects) => {
  const d = idb();
  chunks(subjects, (c) => {
    const ph = inList(c.length);
    d.prepare(`UPDATE moderation_action SET actor_id='erased', note=NULL WHERE actor_id IN (${ph})`).run(...c);
    d.prepare(`UPDATE lexicon_change SET proposer_id='erased' WHERE proposer_id IN (${ph})`).run(...c);
    d.prepare(`UPDATE lexicon_change SET rejected_by='erased' WHERE rejected_by IN (${ph})`).run(...c);
  });
  for (const r of d.prepare("SELECT id, approvals FROM lexicon_change WHERE approvals <> '[]'").all() as { id: string; approvals: string }[]) {
    const list = JSON.parse(r.approvals) as string[];
    if (!list.some(x => subjects.includes(x))) continue;
    d.prepare("UPDATE lexicon_change SET approvals=? WHERE id=?").run(JSON.stringify(list.map(x => (subjects.includes(x) ? "erased" : x))), r.id);
  }
});

// The same hooks on the async data layer (S-251 stage two): they run on the handle of their store, inside the transaction of that store.
registerErasureSubjectsAsync("issues", (personId, db) => pseudonymsOfAsync(personId, db));
registerErasureHookAsync("issues.links", (personId, db) => new IdentityStore(db).eraseIssueLinks(personId));
registerStoreErasureHookAsync("issues", "issues.reporter", (subjects, db) => new IssueErasure(db).reporter(subjects));
registerStoreErasureHookAsync("issues", "issues.me_too", (subjects, db) => new IssueErasure(db).meToo(subjects));
registerStoreErasureHookAsync("issues", "issues.samples", (subjects, db) => new IssueErasure(db).samples(subjects));
registerStoreErasureHookAsync("issues", "issues.appeals", (subjects, db) => new IssueErasure(db).appeals(subjects));
registerErasureHookAsync("issues.officer", (personId, db) => new OfficerRoles(db).erase(personId));
registerStoreErasureHookAsync("issues", "issues.officer_rebuttal", (subjects, db) => new IssueErasure(db).officerRebuttals(subjects));
registerStoreErasureHookAsync("issues", "issues.moderation", (subjects, db) => new IssueErasure(db).moderation(subjects));

// ---------- officer queue ----------
/** Open, visible issues an officer may act on: inside their jurisdiction and (when the role has one) their department. */
export async function officerQueue(actor: string, limit = 100) {
  const r = await roleOfAsync(actor, "officer");
  if (!r) throw new HttpError(403, "officer role required");
  // Scan the open queue in SLA order in chunks until enough rows in THIS role's scope are found. (A fixed LIMIT before the scope filter hid a scoped
  // officer's whole queue as soon as 1000 earlier-due issues existed elsewhere.)
  const want = Math.min(Math.max(limit, 1), 200);
  const reads = new IssueReads(issuesDb());
  const reach = new Map<string, boolean>();
  const mine: IssueRow[] = [];
  for (let off = 0; mine.length < want; off += 500) {
    const rows = await reads.openQueue(off, 500);
    for (const i of rows) {
      if (r.department && r.department !== i.department) continue;
      if (!reach.has(i.village_lgd)) reach.set(i.village_lgd, await coversAsync(r, i.village_lgd));
      if (reach.get(i.village_lgd)) { mine.push(i); if (mine.length >= want) break; }
    }
    if (rows.length < 500) break;
  }
  const support = await reads.supportOf(mine.map(i => i.id));
  const items = mine
    .map(i => ({ id: i.id, channel: i.channel === "assisted" ? "assisted" : "app", category: i.category, department: i.department, status: i.status, village_lgd: i.village_lgd, created_at: i.created_at, sla_due: i.sla_due, esc_level: i.esc_level, overdue: i.sla_due! < iso(clock.now()), description_en: i.desc_en, description_te: i.desc_te, support: support.get(i.id) ?? 0 }));
  return { role: { department: r.department, jurisdiction_lgd: r.jurisdiction_lgd }, items };
}
