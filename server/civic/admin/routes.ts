/**
 * Admin API (S-140) mounted at /api/v1/civic/admin, and the public audit transparency API (S-144) mounted at /api/v1/civic/audit.
 *
 * Roles are changed only through DUAL CONTROL: an admin (with a TOTP code) files a request; a DIFFERENT admin (with their own TOTP code)
 * approves it, and only then is the role granted or revoked. Requests expire after 72 hours. Every step is audited and every list read
 * is logged as a privileged read. Bootstrap the first two admins with ops tooling (`grantRole("system", ...)`).
 *
 *  GET  /admin/me                         any signed-in person: own roles (+ scope, department) and MFA state
 *  POST /admin/mfa/enrol                  admin: start TOTP enrolment -> {secret, otpauth_uri, recovery_codes} (shown once)
 *  POST /admin/mfa/confirm|verify {code} admin: finish enrolment with the first code (verify also checks a code once enrolled)
 *  (/admin/role-requests is an alias of /admin/roles/requests)
 *  GET  /admin/registrations?state=&parent=  admin: account counts by area (district, mandal, village); no individuals (privileged read)
 *  GET  /admin/roles?person_id=&role=     admin: current role holders (privileged read)
 *  GET  /admin/roles/requests?status=     admin: dual-control queue (privileged read)
 *  POST /admin/roles/requests             admin + MFA: {action: grant|revoke, person_id, role, jurisdiction?, department?, reason}
 *  POST /admin/roles/requests/:id/approve admin + MFA, not the requester
 *  POST /admin/roles/requests/:id/reject  admin + MFA (the requester may withdraw)
 *  MFA is sent as header `x-totp-code: 123456` (or body `totp`), or a one-time `recovery_code`.
 *  These routes need a new code each time; everyday content actions elsewhere use requireRecentMfa (one code, 15 minutes).
 *
 *  POST /admin/breakglass/requests        admin + MFA: {purpose, version?, reason}: request dual-control key recovery (S-163, ./breakglass.ts)
 *  GET  /admin/breakglass/requests        admin: all requests (privileged read)
 *  POST /admin/breakglass/requests/:id/approve|deny|export   admin + MFA; two OTHER admins approve; export is single use within 15 minutes
 *
 *  GET /audit/head                        public: latest hash, entry count, anchor info
 *  GET /audit/summary                     public: counts by action class and the break-glass counters (no actors, no key material)
 *  GET /audit/entries?from=&limit=        public, redacted: seq, hour bucket, action class, hashes (no actor/object/meta)
 *  GET /audit/verify                      public: chain check + local head vs last anchored value (+ the witness's own copy when reachable)
 */
import crypto from "node:crypto";
import express, { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import {
  ROLE_NAMES, anchorStatusAsync, auditAsync, auditActionCountsAsync, auditHashAtAsync, auditHeadAsync, auditPrivilegedReadAsync, auditPublicEntriesAsync, getAnchorSink, getKeys, grantRoleAsync, hasRoleAsync, listRolesAsync, listRolesDetailedAsync,
  requireRole, requireAuth, revokeRoleAsync,
} from "../core";
import type { RoleName } from "../core";
import { rateAllowAsync } from "../identity/service";
import { identityDb } from "../core/asyncBridge";
import { AdminStore } from "../../data/repos/admin";
import { CoreStore } from "../../data/repos/core";
import { validateGrantUnitAsync } from "../scope/model";
import { registrationStats } from "./registrations";
import { confirmMfa, enrolMfa, mfaStatus, verifyMfa } from "./mfa";
import { breakGlassError, getBreakGlass, publicBreakGlass } from "./breakglass";
import { KNOWN_PURPOSES } from "../providers/keys";
import { sendError } from "../../http/errors";
import { PageError, encodeCursor, pageOf, parsePage } from "../../http/paging";

export * from "./mfa";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const REQUEST_TTL_MS = 72 * 60 * 60 * 1000;
const DEFAULT_CODES: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 410: "gone", 422: "unprocessable", 429: "rate_limited" };
/** S-265: the body a route always sent ({error: text, ...extra}) plus `code` (the route's own, else one by status), `message` and `request_id`. */
const fail = (res: Response, status: number, error: string, extra: Record<string, unknown> = {}) => {
  sendError(res, status, typeof extra.code === "string" ? extra.code : DEFAULT_CODES[status] ?? (status < 500 ? "bad_request" : "error"), error, { error, ...extra });
};
const wrap = (fn: (req: Request, res: Response) => Promise<void> | void) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (e) { if (!res.headersSent) fail(res, 500, "internal error"); void e; }
};

const store = (): AdminStore => new AdminStore(identityDb());

/** Requires a valid TOTP (or recovery) code from the signed-in admin on the request. */
export function requireMfa(req: Request, res: Response, next: NextFunction): void {
  mfaCheck(req, res).then((ok) => { if (ok) next(); }, next);
}
async function mfaCheck(req: Request, res: Response): Promise<boolean> {
  const pid = req.person!.id;
  const no = (status: number, error: string, extra: Record<string, unknown> = {}): boolean => { fail(res, status, error, extra); return false; };
  const st = await mfaStatus(pid);
  if (!st.confirmed) return no(403, "multi-factor authentication must be set up first (POST /admin/mfa/enrol)", { code: "mfa_enrol_required" });
  const code = str(req.headers["x-totp-code"] || req.body?.totp).replace(/\s/g, "");
  const recovery = str(req.headers["x-recovery-code"] || req.body?.recovery_code);
  if (!code && !recovery) return no(403, "a current authenticator code is required (x-totp-code)", { code: "mfa_required" });
  // only an attempt that carries a code counts against the limit: a request without one can guess nothing
  if (!(await rateAllowAsync("mfa:" + pid, 10, 15 * 60 * 1000))) return no(429, "too many MFA attempts; wait and retry");
  const r = await verifyMfa(pid, { code, recovery });
  if (!r.ok) { await auditAsync(pid, "admin.mfa.failed", "person:" + pid, {}); return no(403, "invalid or reused authenticator code", { code: "mfa_invalid" }); }
  return true;
}

/** How long one code covers the everyday content actions (S-277, owner decision 2026-12-26). Role changes, officer verification and the other sensitive actions use requireMfa. */
export const STEP_UP_MS = 15 * 60 * 1000;
/** "person session" -> when it ends. In memory only: a restart, or a second server, asks for a code again. */
const steppedUp = new Map<string, number>();

/** Like requireMfa, but one accepted code covers this sign-in session for STEP_UP_MS. Use does not extend the time. */
export function requireRecentMfa(req: Request, res: Response, next: NextFunction): void {
  recentCheck(req, res).then((ok) => { if (ok) next(); }, next);
}
async function recentCheck(req: Request, res: Response): Promise<boolean> {
  const key = req.sessionId ? req.person!.id + " " + req.sessionId : null; // no session id: a code every time
  if (key && Date.now() < (steppedUp.get(key) ?? 0)) return true;
  if (!(await mfaCheck(req, res))) return false;
  if (key) {
    const now = Date.now();
    for (const [k, until] of steppedUp) if (until <= now) steppedUp.delete(k);
    steppedUp.set(key, now + STEP_UP_MS);
  }
  return true;
}

export const adminRouter = Router();
adminRouter.use(express.json({ limit: "10kb" }));

adminRouter.get("/me", requireAuth, wrap(async (req, res) => {
  const pid = req.person!.id;
  const detailed = await listRolesDetailedAsync(pid);
  const details = [...detailed.map((r) => ({ role: r.role, jurisdiction: r.jurisdiction, department: r.department }))];
  for (const r of await listRolesAsync(pid)) if (!details.some((x) => x.role === r.role)) details.push({ role: r.role, jurisdiction: r.jurisdiction, department: null }); // bridged (volunteer)
  const isAdmin = await hasRoleAsync(pid, "admin");
  // roles = role names (empty for a plain citizen, so no console tabs show); role_details carries scope + department.
  res.json({ person_id: pid, roles: [...new Set(details.map((d) => d.role))], role_details: details, is_admin: isAdmin, mfa: await mfaStatus(pid) });
}));

adminRouter.post("/mfa/enrol", requireRole("admin"), wrap(async (req, res) => {
  try { res.status(201).json(await enrolMfa(req.person!.id)); } catch { fail(res, 409, "multi-factor authentication is already set up"); }
}));
adminRouter.post("/mfa/confirm", requireRole("admin"), wrap(async (req, res) => {
  if (!(await rateAllowAsync("mfa:" + req.person!.id, 10, 15 * 60 * 1000))) return fail(res, 429, "too many attempts; wait and retry");
  if (!(await confirmMfa(req.person!.id, str(req.body?.code).replace(/\s/g, "")))) return fail(res, 400, "invalid code, or nothing to confirm");
  res.json({ ok: true, mfa: await mfaStatus(req.person!.id) });
}));

adminRouter.post("/mfa/verify", requireRole("admin"), wrap(async (req, res) => {
  const pid = req.person!.id;
  if (!(await rateAllowAsync("mfa:" + pid, 10, 15 * 60 * 1000))) return fail(res, 429, "too many attempts; wait and retry");
  const code = str(req.body?.code).replace(/\s/g, "");
  if (!(await mfaStatus(pid)).confirmed) { if (!(await confirmMfa(pid, code))) return fail(res, 400, "invalid code, or nothing to confirm"); return void res.json({ ok: true, mfa: await mfaStatus(pid) }); }
  const r = await verifyMfa(pid, { code, recovery: str(req.body?.recovery_code) });
  if (!r.ok) return fail(res, 403, "invalid or reused authenticator code", { code: "mfa_invalid" });
  res.json({ ok: true, mfa: await mfaStatus(pid) });
}));

export class RoleRequestError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}
/**
 * The dual-control filing step, shared by the admin API and the officer onboarding queue (server/civic/officers): validates, refuses a
 * self grant and an identical pending request, stores the pending request and audits it. A DIFFERENT admin must approve it.
 * The caller has already authenticated the admin and checked the second factor.
 */
export async function insertRoleRequest(me: string, a: { action: "grant" | "revoke"; personId: string; role: RoleName; jurisdiction: string; department: string; reason: string }): Promise<{ id: string; status: "pending"; expires_at: string }> {
  const { action, personId, role, jurisdiction, department, reason } = a;
  if (!ROLE_NAMES.includes(role)) throw new RoleRequestError(400, "unknown role", { roles: ROLE_NAMES });
  if (action === "grant") { const bad = await validateGrantUnitAsync(role, jurisdiction); if (bad) throw new RoleRequestError(400, "invalid jurisdiction for this role", { code: bad }); } // S-40: politician = a constituency; journalist / eci_liaison = state-level
  const d = store();
  if (!(await d.personExists(personId))) throw new RoleRequestError(404, "person not found");
  if (action === "grant" && personId === me) throw new RoleRequestError(403, "you cannot request a role for yourself", { code: "self_grant" });
  await expireRequests();
  if (await d.identicalPending(action, personId, role, jurisdiction)) {
    throw new RoleRequestError(409, "an identical request is already waiting for approval");
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const expires = new Date(now + REQUEST_TTL_MS).toISOString();
  await d.insertRequest({ id, action, person_id: personId, role, jurisdiction, department, reason, requested_by: me, at: new Date(now).toISOString(), expires_at: expires });
  await auditAsync(me, "admin.role_request.create", "person:" + personId, { request: id, action, role, jurisdiction });
  return { id, status: "pending", expires_at: expires };
}

adminRouter.get("/registrations", requireRole("admin"), wrap(async (req, res) => {
  const state = str(req.query.state) || "AP";
  if (state !== "AP" && state !== "TG") return fail(res, 400, "state must be AP or TG");
  const parent = str(req.query.parent).slice(0, 64) || null;
  const stats = await registrationStats(await store().registrationRows(), await store().roleCounts(), { state, parent });
  await auditPrivilegedReadAsync(req.person!.id, "registrations", "admin views registration statistics");
  res.json(stats);
}));

adminRouter.get("/roles", requireRole("admin"), wrap(async (req, res) => {
  const rows = (await store().roleHolders(str(req.query.person_id), str(req.query.role))) as Record<string, string>[];
  await auditPrivilegedReadAsync(req.person!.id, "roles", "admin lists role holders");
  res.json({ roles: rows.map((r) => ({ ...r, jurisdiction: r.jurisdiction || null, department: r.department || null })) });
}));

const publicRequest = (r: Record<string, unknown>) => ({
  id: r.id, action: r.action, person_id: r.person_id, role: r.role, jurisdiction: r.jurisdiction || null, department: r.department || null, reason: r.reason,
  requested_by: r.requested_by, status: r.status, created_at: r.created_at, expires_at: r.expires_at, decided_by: r.decided_by ?? null, decided_at: r.decided_at ?? null,
});
const expireRequests = (): Promise<void> => store().expire(new Date().toISOString());

adminRouter.get(["/roles/requests", "/role-requests"], requireRole("admin"), wrap(async (req, res) => {
  await expireRequests();
  const status = str(req.query.status) || "pending";
  // S-265, S-277: always paged, newest first. Without `limit` or `cursor` a page is 200 rows, and `next_cursor` appears only when there are more.
  let asked;
  try { asked = parsePage(req.query, "role-requests", ["string", "string"]); } catch (e) { if (e instanceof PageError) return void fail(res, 400, e.message, { code: e.code }); throw e; }
  const page = asked ?? { limit: 200, after: null };
  const cut = pageOf((await store().requestsAfter(status, page.after as [string, string] | null, page.limit + 1)) as Record<string, string>[], page, "role-requests", (r) => [r.created_at, r.id]);
  await auditPrivilegedReadAsync(req.person!.id, "role_requests", "admin lists dual-control queue");
  res.json({ requests: cut.rows.map(publicRequest), ...(asked || cut.next_cursor ? { next_cursor: cut.next_cursor } : {}) });
}));

adminRouter.post(["/roles/requests", "/role-requests"], requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const me = req.person!.id;
  const action = str(req.body?.action), personId = str(req.body?.person_id), role = str(req.body?.role) as RoleName;
  const jurisdiction = str(req.body?.jurisdiction).slice(0, 64), department = str(req.body?.department).slice(0, 64), reason = str(req.body?.reason).trim();
  if (action !== "grant" && action !== "revoke") return fail(res, 400, "action must be grant or revoke");
  if (reason.length < 5 || reason.length > 300) return fail(res, 400, "reason (5 to 300 characters) is required");
  try { res.status(201).json(await insertRoleRequest(me, { action, personId, role, jurisdiction, department, reason })); }
  catch (e) { if (e instanceof RoleRequestError) return fail(res, e.status, e.message, e.extra); throw e; }
}));

/** The answer to the decision that lost the race: what the request says now. */
async function alreadyDecided(res: Response, id: string): Promise<void> {
  const now = (await store().request(id)) as { status?: string } | undefined;
  fail(res, 409, `request already ${now?.status ?? "decided"}`);
}

adminRouter.post(["/roles/requests/:id/approve", "/role-requests/:id/approve"], requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const me = req.person!.id;
  await expireRequests();
  const r = (await store().request(str(req.params.id))) as Record<string, string> | undefined;
  if (!r) return fail(res, 404, "request not found");
  if (r.status === "expired") return fail(res, 410, "request expired", { code: "request_expired" });
  if (r.status !== "pending") return fail(res, 409, `request already ${r.status}`);
  if (r.requested_by === me) { await auditAsync(me, "admin.role_request.self_approval_refused", "request:" + r.id, {}); return fail(res, 403, "a different admin must approve this request", { code: "dual_control" }); }
  if (r.action === "grant" && r.person_id === me) { await auditAsync(me, "admin.role_request.self_approval_refused", "request:" + r.id, { subject: "self_grant" }); return fail(res, 403, "you cannot approve a role for yourself", { code: "self_grant" }); }
  try {
    await identityDb().tx(async (t) => {
      // claim the request first: only the decision that moves it out of "pending" may touch roles, and a later failure rolls the claim back
      if (!(await new AdminStore(t).approve(r.id, me, new Date().toISOString()))) throw new Error("already_decided");
      if (r.action === "grant") await grantRoleAsync(me, r.person_id, r.role as RoleName, r.jurisdiction || null, r.department || null, t);
      else {
        if (r.role === "admin" && (await new CoreStore(t).adminCount()) <= 1) throw new Error("last_admin");
        await revokeRoleAsync(me, r.person_id, r.role as RoleName, t);
      }
    });
  } catch (e) {
    if ((e as Error).message === "last_admin") return fail(res, 409, "cannot revoke the last admin", { code: "last_admin" });
    if ((e as Error).message === "already_decided") return alreadyDecided(res, r.id);
    throw e;
  }
  await auditAsync(me, "admin.role_request.approve", "person:" + r.person_id, { request: r.id, requested_by: r.requested_by, action: r.action, role: r.role }); // after the commit: a rolled-back approval leaves no entry
  res.json({ ok: true, status: "approved" });
}));

adminRouter.post(["/roles/requests/:id/reject", "/role-requests/:id/reject"], requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const me = req.person!.id;
  await expireRequests();
  const r = (await store().request(str(req.params.id))) as Record<string, string> | undefined;
  if (!r) return fail(res, 404, "request not found");
  if (r.status !== "pending") return fail(res, 409, `request already ${r.status}`);
  if (!(await store().reject(r.id, me, new Date().toISOString()))) return alreadyDecided(res, r.id);
  await auditAsync(me, "admin.role_request.reject", "person:" + r.person_id, { request: r.id, requested_by: r.requested_by });
  res.json({ ok: true, status: "rejected" });
}));

// ---------------------------------------------------------------------------------------------
// Break-glass (S-163): dual-control key recovery. Every step is audited by the engine (keys.breakglass.*).
// ---------------------------------------------------------------------------------------------

const noBreakGlass = (res: Response) => fail(res, 501, "break-glass is not available with this key provider", { code: "break_glass_unavailable" });
const bgFail = (res: Response, e: unknown) => { const x = breakGlassError(e); fail(res, x.status, x.error, { code: x.code }); };

adminRouter.get("/breakglass/requests", requireRole("admin"), wrap(async (req, res) => {
  const bg = getBreakGlass();
  if (!bg) return noBreakGlass(res);
  await auditPrivilegedReadAsync(req.person!.id, "breakglass_requests", "admin lists break-glass requests");
  res.json({ requests: bg.list().map(publicBreakGlass) });
}));

adminRouter.post("/breakglass/requests", requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const bg = getBreakGlass();
  if (!bg) return noBreakGlass(res);
  const purpose = str(req.body?.purpose);
  if (!(KNOWN_PURPOSES as readonly string[]).includes(purpose)) return fail(res, 400, "unknown key purpose", { code: "unknown_purpose" });
  const k = getKeys() as unknown as { keyInfo?: (p: string) => { version: number } };
  let version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) { try { version = k.keyInfo ? k.keyInfo(purpose).version : NaN; } catch { version = NaN; } }
  if (!Number.isInteger(version) || version < 1) return fail(res, 400, "version must be a positive integer", { code: "bad_version" });
  try { res.status(201).json(publicBreakGlass(await bg.request(req.person!.id, { purpose, version, reason: str(req.body?.reason) }))); } catch (e) { bgFail(res, e); }
}));

adminRouter.post("/breakglass/requests/:id/approve", requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const bg = getBreakGlass();
  if (!bg) return noBreakGlass(res);
  const me = req.person!.id, id = str(req.params.id);
  try { const r = await bg.approve(id, me); res.json({ ok: true, ...r }); }
  catch (e) {
    if (/own break-glass/.test((e as Error).message)) await auditAsync(me, "keys.breakglass.self_approval_refused", id, {});
    bgFail(res, e);
  }
}));

adminRouter.post("/breakglass/requests/:id/deny", requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const bg = getBreakGlass();
  if (!bg) return noBreakGlass(res);
  try { await bg.deny(str(req.params.id), req.person!.id); res.json({ ok: true, status: "denied" }); } catch (e) { bgFail(res, e); }
}));

adminRouter.post("/breakglass/requests/:id/export", requireRole("admin"), requireMfa, wrap(async (req, res) => {
  const bg = getBreakGlass();
  if (!bg) return noBreakGlass(res);
  try {
    const bundle = await bg.exportRecoveryBundle(str(req.params.id), req.person!.id);
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, bundle, note: "the data key wrapped under the recovery KEK; this grant is now used and cannot be used again" });
  } catch (e) { bgFail(res, e); }
}));

// ---------------------------------------------------------------------------------------------
// Public audit transparency (S-144)
// ---------------------------------------------------------------------------------------------

export const auditRouter = Router();
const pubLimit = (name: string, limit: number) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try { if (!(await rateAllowAsync(`auditpub:${name}:${req.ip || "?"}`, limit, 60 * 1000))) return void fail(res, 429, "too many requests; wait and retry"); } catch (e) { return next(e); }
  next();
};

auditRouter.get("/head", pubLimit("head", 120), wrap(async (_req, res) => {
  const h = await auditHeadAsync();
  const a = await anchorStatusAsync();
  res.json({
    head: h ? { seq: h.seq, hash: h.hash, ts: h.ts } : null,
    count: h?.count ?? 0,
    anchor: { sink: a.sink, configured: a.sink !== "none", last: a.last_anchor, unanchored_entries: a.unanchored_entries },
  });
}));

/** Counts only: how many entries per action class, and how often break-glass was requested, approved, denied and used. No actor, object or metadata. */
auditRouter.get("/summary", pubLimit("summary", 60), wrap(async (_req, res) => {
  const rows = await auditActionCountsAsync();
  const byClass: Record<string, number> = {};
  const bg = { requests: 0, approvals: 0, denials: 0, uses: 0, self_approval_refusals: 0 };
  let total = 0;
  for (const r of rows) {
    total += r.n;
    const cls = r.action.split(/[._]/)[0].slice(0, 24);
    byClass[cls] = (byClass[cls] ?? 0) + r.n;
    if (r.action === "keys.breakglass.request") bg.requests += r.n;
    else if (r.action === "keys.breakglass.approve") bg.approvals += r.n;
    else if (r.action === "keys.breakglass.deny") bg.denials += r.n;
    else if (r.action === "keys.breakglass.export" || r.action === "keys.breakglass.use") bg.uses += r.n;
    else if (r.action === "keys.breakglass.self_approval_refused") bg.self_approval_refusals += r.n;
  }
  res.json({ total, by_class: byClass, break_glass: bg });
}));

auditRouter.get("/entries", pubLimit("entries", 60), wrap(async (req, res) => {
  // S-265: `cursor` continues where `next_cursor` of the last page stopped (limit then follows the shared 1..200 rule); without `cursor` the old `from`,
  // `limit` (to 500) and `next_from` work as before, and `next_cursor` is added to every answer.
  let page;
  try { page = req.query.cursor === undefined ? null : parsePage(req.query, "audit-entries", ["number"]); } catch (e) { if (e instanceof PageError) return void fail(res, 400, e.message, { code: e.code }); throw e; }
  const out = await auditPublicEntriesAsync(page?.after ? Number(page.after[0]) : Number(req.query.from) || 1, page ? page.limit : Number(req.query.limit) || 200);
  res.json({ ...out, next_cursor: out.next_from === null ? null : encodeCursor("audit-entries", [out.next_from]) });
}));

auditRouter.get("/verify", pubLimit("verify", 6), wrap(async (_req, res) => {
  const a = await anchorStatusAsync();
  const sink = getAnchorSink();
  let witness: { reachable: boolean; seq?: number; hash?: string; matches_local?: boolean } | null = null;
  if (sink.fetchLast) {
    try {
      const w = await sink.fetchLast();
      if (w) {
        witness = { reachable: true, seq: w.seq, hash: w.hash, matches_local: (await auditHashAtAsync(w.seq)) === w.hash };
      } else witness = { reachable: true };
    } catch { witness = { reachable: false }; }
  }
  const ok = a.chain_ok && a.anchor_matches_chain !== false && witness?.matches_local !== false;
  res.status(ok ? 200 : 409).json({ ok, ...a, witness });
}));
