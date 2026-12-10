/**
 * Consultation registry (S-35 / E2E-44; DESIGN_2028 3.6). Routes are assembled in ./index (mounted at /api/v1/civic/consultations).
 *
 * Lifecycle: draft -> in_review (public from here) -> approved (two panel approvals on the content hash) -> open (publish) -> closed
 * -> completed (only with a published closing report). Content (clauses, EN/TE plain-language summaries, audio metadata) is frozen
 * once submitted; a correction is a new version (sha256 of canonical JSON) that needs the same panel approvals and writes a public
 * change log entry. Anyone may READ without login.
 */
import crypto from "node:crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import express from "express";
import { auditAsync, canonicalJson, hasRoleAsync, listRolesDetailedAsync, requireAuth, requireRole } from "../core";
import { rateAllowAsync } from "../identity/service";
import type { Db } from "../../data";
import { ConsultationStore, type CorrectionRow } from "../../data/repos/consultations";
import { sdb, surveyTx } from "../surveys/db";
import { checkWording, reviewerConflictAsync } from "../surveys/panel";
import { SCOPE_UNIT_KEYS, registryNow } from "../surveys/types";
import type { Scope, ScopeUnits } from "../surveys/types";
import "./schema"; // registers the consultation tables
import {
  UUID, cfg, consultActor, consultationPolicy, disclaimer, fail, hashContent, isRefusal, iso, lim, refusal, str, trim, wrap,
} from "./types";
import type { AudioRef, ClauseContent, ConsultationContent, ConsultationRow } from "./types";

/** The consultation tables on `db`: the survey store, or the transaction a caller is in. */
export const consultations = (db: Db = sdb()): ConsultationStore => new ConsultationStore(db);

export const getConsultation = async (id: string): Promise<ConsultationRow | undefined> => (UUID.test(id) ? consultations().get(id) : undefined);

/** A public log entry, written in the transaction of the change it records. */
export function logEvent(tx: Db, id: string, kind: string, detail: Record<string, unknown>, at: Date): Promise<void> {
  return consultations(tx).log(id, kind, iso(at), canonicalJson(detail));
}

/** The content of the CURRENT public version (the draft while unregistered). */
export async function currentContent(c: ConsultationRow, db?: Db): Promise<ConsultationContent> {
  if (!c.registered_at) return JSON.parse(c.draft_json) as ConsultationContent;
  const v = await consultations(db).version(c.id, c.version);
  return JSON.parse(v ? v.content_json : c.draft_json) as ConsultationContent;
}

// ---------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------

/** The department a person may act for: an officer's own department; an admin names one. */
export async function officerDepartment(personId: string): Promise<string | null> {
  const r = (await listRolesDetailedAsync(personId)).find((x) => x.role === "officer" && x.department);
  return r ? r.department!.slice(0, 64) : null;
}
const sameDept = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Staff role of a person for one consultation: admin, officer of the department, moderator, survey_panel. */
export async function staffRole(personId: string, c: ConsultationRow): Promise<"admin" | "officer" | "moderator" | "panel" | null> {
  if (await hasRoleAsync(personId, "admin")) return "admin";
  const d = await officerDepartment(personId);
  if (d && sameDept(d, c.department) && await hasRoleAsync(personId, "officer")) return "officer";
  if (await hasRoleAsync(personId, "moderator")) return "moderator";
  if (await hasRoleAsync(personId, "survey_panel")) return "panel";
  return null;
}
/** May this person act as the owning department (creator, or an officer of that department, or an admin)? */
export const isOwner = async (personId: string, c: ConsultationRow): Promise<boolean> => {
  const r = await staffRole(personId, c);
  return r === "admin" || r === "officer" || c.creator_pseudonym === consultActor(personId);
};

// ---------------------------------------------------------------------------------------------
// Content validation
// ---------------------------------------------------------------------------------------------

type Bad = { status: 400; code: string; extra?: Record<string, unknown> };
const bad = (code: string, extra?: Record<string, unknown>): Bad => ({ status: 400, code, extra });
export const isBad = (x: unknown): x is Bad => !!x && typeof x === "object" && (x as Bad).status === 400 && "code" in (x as object);

function parseIso(v: unknown): string | null {
  const s = str(v);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function parseScope(v: unknown): Scope | Bad {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const state = str(o.state).trim().toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(state)) return bad("scope_state_required");
  const units: ScopeUnits = {};
  const raw = (o.units && typeof o.units === "object" ? o.units : {}) as Record<string, unknown>;
  let total = 0;
  for (const k of Object.keys(raw)) {
    if (!(SCOPE_UNIT_KEYS as readonly string[]).includes(k)) return bad("scope_unit_unknown", { unit: k });
    const arr = raw[k];
    if (!Array.isArray(arr)) return bad("scope_unit_invalid", { unit: k });
    const vals = [...new Set(arr.map((x) => (typeof x === "number" ? String(x) : str(x).trim())))].filter(Boolean);
    if (vals.some((x) => !/^[A-Za-z0-9_-]{1,32}$/.test(x))) return bad("scope_unit_invalid", { unit: k });
    total += vals.length;
    if (vals.length) (units as Record<string, string[]>)[k] = vals.sort();
  }
  if (total > 200) return bad("scope_too_large");
  return { state, units };
}

/** True when the URL is an https link on an official (government) domain. */
export function officialUrl(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:") return false;
    const h = url.hostname.toLowerCase();
    return consultationPolicy().official_domain_suffixes.some((s) => h === s || h.endsWith("." + s));
  } catch { return false; }
}

function parseAudio(v: unknown, groups: string[], clause: number): AudioRef[] | Bad {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return bad("audio_invalid", { clause });
  const out: AudioRef[] = [];
  for (const a of v) {
    const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    const group = trim(o.group, lim("max_group_chars"));
    if (!groups.includes(group)) return bad("audio_group_unknown", { clause, group });
    const status = str(o.status) || "placeholder";
    if (status === "reviewed") return bad("audio_review_is_a_human_step", { clause, hint: "a recording is marked reviewed only by a panel reviewer, never by input" });
    if (status !== "placeholder" && status !== "recorded") return bad("audio_status_invalid", { clause });
    const file_id = o.file_id === null || o.file_id === undefined || o.file_id === "" ? null : str(o.file_id);
    if (file_id !== null && !/^[A-Za-z0-9_.-]{1,80}$/.test(file_id)) return bad("audio_file_invalid", { clause });
    if (status === "recorded" && !file_id) return bad("audio_file_required", { clause });
    const d = Number(o.duration_s);
    if (!Number.isFinite(d) || d <= 0 || d > lim("max_audio_seconds")) return bad("audio_duration_invalid", { clause, max_seconds: lim("max_audio_seconds") });
    if (out.some((x) => x.group === group)) return bad("audio_group_duplicate", { clause, group });
    out.push({ group, file_id, duration_s: Math.round(d * 10) / 10, status });
  }
  return out;
}

/**
 * Parse a content document. `strict` (submit) also requires both summaries on every clause and Telugu text; a draft may be partial
 * but every supplied value is still checked.
 */
export function parseContent(body: Record<string, unknown>, department: string, strict: boolean, now: Date): ConsultationContent | Bad {
  const title_en = trim(body.title_en, lim("max_title_chars") + 1);
  if (title_en.length < 3 || title_en.length > lim("max_title_chars")) return bad("title_invalid");
  const title_te = trim(body.title_te, lim("max_title_chars") + 1) || null;
  if (title_te && title_te.length > lim("max_title_chars")) return bad("title_invalid");
  if (strict && lim("require_telugu_at_submit") && !title_te) return bad("telugu_required", { where: "title" });
  const bill_ref = trim(body.bill_ref, lim("max_bill_ref_chars") + 1);
  if (bill_ref.length < 3 || bill_ref.length > lim("max_bill_ref_chars")) return bad("bill_ref_invalid");
  const source_url = str(body.source_url).trim();
  if (!officialUrl(source_url)) return bad("source_url_not_official", { allowed_suffixes: consultationPolicy().official_domain_suffixes });
  const scope = parseScope(body.scope);
  if (isBad(scope)) return scope;
  const opens_at = parseIso(body.opens_at), closes_at = parseIso(body.closes_at);
  if (!opens_at || !closes_at || Date.parse(closes_at) <= Date.parse(opens_at)) return bad("window_invalid");
  if (Date.parse(closes_at) <= now.getTime()) return bad("closes_in_past");
  if (Date.parse(closes_at) - Date.parse(opens_at) > lim("max_duration_days") * 86_400_000) return bad("window_too_long", { max_days: lim("max_duration_days") });
  const rawGroups = Array.isArray(body.affected_groups) ? body.affected_groups : [];
  const affected_groups = [...new Set(rawGroups.map((g) => trim(g, lim("max_group_chars") + 1).toLowerCase()))].filter(Boolean);
  if (!affected_groups.length || affected_groups.length > lim("max_groups") || affected_groups.some((g) => g.length > lim("max_group_chars"))) return bad("affected_groups_invalid", { max: lim("max_groups") });
  const rc = body.clauses;
  if (!Array.isArray(rc) || rc.length < 1) return bad("clauses_required");
  if (rc.length > lim("max_clauses")) return bad("too_many_clauses", { max: lim("max_clauses") });
  const clauses: ClauseContent[] = [];
  for (let i = 0; i < rc.length; i++) {
    const c = (rc[i] && typeof rc[i] === "object" ? rc[i] : {}) as Record<string, unknown>;
    const n = i + 1;
    if (c.n !== undefined && Number(c.n) !== n) return bad("clause_numbering", { expected: n });
    const original_text = str(c.original_text).trim().slice(0, lim("max_original_chars") + 1) || null;
    const original_ref = trim(c.original_ref, lim("max_ref_chars") + 1) || null;
    if ((original_text && original_text.length > lim("max_original_chars")) || (original_ref && original_ref.length > lim("max_ref_chars"))) return bad("clause_text_invalid", { clause: n });
    if (strict && !original_text && !original_ref) return bad("clause_original_required", { clause: n });
    const summary_en = trim(c.summary_en, lim("max_summary_chars") + 1), summary_te = trim(c.summary_te, lim("max_summary_chars") + 1);
    if (summary_en.length > lim("max_summary_chars") || summary_te.length > lim("max_summary_chars")) return bad("summary_invalid", { clause: n });
    if (strict && (summary_en.length < lim("min_summary_chars") || summary_te.length < lim("min_summary_chars"))) return bad("summaries_required", { clause: n, hint: "both EN and TE plain-language summaries are required" });
    const audio = parseAudio(c.audio, affected_groups, n);
    if (isBad(audio)) return audio;
    clauses.push({ n, original_text, original_ref, summary_en, summary_te, audio });
  }
  return { title_en, title_te, department, bill_ref, source_url, scope, opens_at, closes_at, affected_groups, clauses };
}

/** Machine wording checks (banned framing, leading words) on the title and every plain-language summary. */
export function contentFindings(c: ConsultationContent) {
  const out = checkWording(c.title_en, c.title_te, []);
  for (const cl of c.clauses) {
    out.push(...checkWording(cl.summary_en, cl.summary_te || null, []).map((f) => ({ ...f, where: `clause${cl.n}.${f.where === "title_te" ? "summary_te" : "summary_en"}` })));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Public payloads
// ---------------------------------------------------------------------------------------------

export const reportRow = (id: string, db?: Db) => consultations(db).report(id);

function reportStateOf(c: ConsultationRow, published: boolean, now: Date) {
  const closed = c.status === "closed" || c.status === "completed";
  const due = closed && c.closed_at && c.close_reason !== "expired_unopened" ? new Date(Date.parse(c.closes_at) + cfg.reportDueDays() * 86_400_000).toISOString() : null;
  return {
    status: published ? "published" : closed ? "pending" : "not_due",
    due_at: due,
    overdue: !!due && !published && now.getTime() > Date.parse(due),
  };
}
export const reportState = async (c: ConsultationRow, now: Date, db?: Db) => reportStateOf(c, !!(await reportRow(c.id, db)), now);

function summary(c: ConsultationRow, closing_report: ReturnType<typeof reportStateOf>) {
  return {
    id: c.id, status: c.status, department: c.department, title_en: c.title_en, title_te: c.title_te, bill_ref: c.bill_ref, source_url: c.source_url,
    scope: { state: c.scope_state, units: JSON.parse(c.scope_units) as ScopeUnits }, opens_at: c.opens_at, closes_at: c.closes_at,
    registered_at: c.registered_at, approved_at: c.approved_at, published_at: c.published_at, closed_at: c.closed_at, completed_at: c.completed_at,
    version: c.version, content_hash: c.content_hash, closing_report, ...disclaimer(),
  };
}

/** A registry list item: the summary plus what a card shows (affected groups, clause count) so no per-card detail fetch is needed. */
function listItem(c: ConsultationRow, content: ConsultationContent, published: boolean, now: Date) {
  return { ...summary(c, reportStateOf(c, published, now)), affected_groups: content.affected_groups, clause_count: content.clauses.length };
}

/** Audio status as the public sees it: a human review row turns "recorded" into "reviewed"; nothing else ever does. */
async function clausePublic(c: ConsultationRow, cl: ClauseContent) {
  const reviewed = new Set((await consultations().reviewedAudio(c.id, cl.n)).map((r) => r.group_key + "|" + r.file_id));
  return {
    n: cl.n, original_text: cl.original_text, original_ref: cl.original_ref, summary_en: cl.summary_en, summary_te: cl.summary_te,
    audio: cl.audio.map((a) => ({ ...a, status: a.status === "recorded" && a.file_id && reviewed.has(a.group + "|" + a.file_id) ? "reviewed" : a.status })),
  };
}

export async function panelSummary(c: ConsultationRow, hash = c.content_hash) {
  const rows = await consultations().panelReviews(c.id);
  const cur = rows.filter((r) => r.content_hash === hash);
  return {
    required_approvals: consultationPolicy().panel.min_approvals,
    approvals: cur.filter((r) => r.decision === "approve").length, rejections: cur.filter((r) => r.decision === "reject").length,
    decisions: rows.map((r) => ({ version: r.version, content_hash: r.content_hash, decision: r.decision, notes: r.notes, at: r.at, current: r.content_hash === hash })),
  };
}

async function detail(c: ConsultationRow, now: Date) {
  const content = await currentContent(c);
  const versions = await consultations().versions(c.id);
  const clauses: Awaited<ReturnType<typeof clausePublic>>[] = [];
  for (const cl of content.clauses) clauses.push(await clausePublic(c, cl));
  return {
    ...summary(c, await reportState(c, now)), affected_groups: content.affected_groups, clauses, versions, panel: await panelSummary(c),
    stances: consultationPolicy().stances,
  };
}

const pubLimit = (name: string, limit: number) => (req: Request, res: Response, next: express.NextFunction): void => {
  rateAllowAsync(`consultpub:${name}:${req.ip || "?"}`, limit, 60 * 1000).then(
    (ok) => { if (ok) next(); else fail(res, 429, "too_many_requests"); },
    () => fail(res, 500, "internal_error"),
  );
};
const cacheShort = (res: Response) => res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
const enc = (a: string, b: string) => Buffer.from(`${a}|${b}`).toString("base64url");
const dec = (c: string): [string, string] | null => { try { const [a, b] = Buffer.from(c, "base64url").toString().split("|"); return a && b ? [a, b] : null; } catch { return null; } };

export const visible = (c: ConsultationRow | undefined): c is ConsultationRow => !!c && c.status !== "draft" && !!c.registered_at;

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

export const registryRouter = Router();
registryRouter.use(express.json({ limit: "512kb" }));
const CREATORS = requireRole("officer", "admin");

registryRouter.get("/", pubLimit("list", 120), wrap(async (req, res) => {
  const now = registryNow();
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 20));
  const status = str(req.query.status), department = str(req.query.department).trim(), q = str(req.query.q).trim().slice(0, 100);
  const state = str(req.query.state).trim().toUpperCase();
  if (state && !/^[A-Z]{2,3}$/.test(state)) return fail(res, 400, "state_invalid");
  const overdueOnly = req.query.overdue === "1";
  const cursor = req.query.cursor ? dec(str(req.query.cursor)) : null;
  if (req.query.cursor && !cursor) return fail(res, 400, "cursor_invalid");
  const rows = await consultations().listPublic({ status, department, state, q, cursor });
  const ids = rows.map((r) => r.id);
  const contents = await consultations().versionContents(ids);
  const reported = await consultations().reported(ids);
  const out: ReturnType<typeof listItem>[] = [];
  let next: string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const content = JSON.parse(contents.get(`${rows[i].id}|${rows[i].version}`) ?? rows[i].draft_json) as ConsultationContent;
    const s = listItem(rows[i], content, reported.has(rows[i].id), now);
    if (overdueOnly && !s.closing_report.overdue) continue;
    out.push(s);
    if (out.length >= limit) { if (i < rows.length - 1) next = enc(rows[i].registered_at!, rows[i].id); break; }
  }
  cacheShort(res);
  res.json({ consultations: out, next_cursor: next, ...disclaimer() });
}));

registryRouter.get("/mine", CREATORS, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const dept = await officerDepartment(me);
  const rows = await hasRoleAsync(me, "admin") ? await consultations().listAll() : await consultations().listOwn(consultActor(me), dept ?? "");
  const out: Record<string, unknown>[] = [];
  for (const c of rows) out.push({ ...await detail(c, now), findings: c.status === "draft" ? contentFindings(await currentContent(c)) : [] });
  res.json({ consultations: out, ...disclaimer() });
}));

registryRouter.get("/:id", pubLimit("get", 240), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  cacheShort(res);
  res.json(await detail(c, registryNow()));
}));

registryRouter.get("/:id/clauses/:n", pubLimit("clause", 240), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const cl = (await currentContent(c)).clauses.find((x) => x.n === Number(req.params.n));
  if (!cl) return fail(res, 404, "clause_not_found");
  cacheShort(res);
  res.json({ consultation_id: c.id, version: c.version, content_hash: c.content_hash, clause: await clausePublic(c, cl), stances: consultationPolicy().stances, ...disclaimer() });
}));

registryRouter.get("/:id/versions/:n", pubLimit("ver", 240), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const n = Number(req.params.n);
  const v = Number.isSafeInteger(n) ? await consultations().version(c.id, n) : undefined;
  if (!v) return fail(res, 404, "not_found");
  res.json({ version: v.version, content_hash: v.content_hash, created_at: v.created_at, note_en: v.note_en, note_te: v.note_te, content: JSON.parse(v.content_json), hash_algorithm: "sha256(canonical JSON of content)" });
}));

registryRouter.get("/:id/log", pubLimit("log", 120), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const after = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(Number(req.query.after)) || 0));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit)) || 100));
  const rows = await consultations().logEntries(c.id, after, limit);
  cacheShort(res);
  res.json({ entries: rows.map((r) => ({ seq: r.seq, kind: r.kind, at: r.at, detail: JSON.parse(r.detail) })), next_after: rows.length === limit ? rows[rows.length - 1].seq : null });
}));

// ---- create / edit / submit ---------------------------------------------------------------------
// Every change below locks the consultation row first and decides from that row, so simultaneous requests (also on two servers) are
// handled one after the other. Audit entries are written after the transaction committed (surveys/db.ts).

async function resolveDepartment(personId: string, body: Record<string, unknown>): Promise<{ ok: true; dept: string } | { ok: false; status: number; code: string }> {
  const own = await officerDepartment(personId);
  if (own && await hasRoleAsync(personId, "officer")) return { ok: true, dept: own };
  if (await hasRoleAsync(personId, "admin")) {
    const d = trim(body.department, 64);
    return d.length >= 2 ? { ok: true, dept: d } : { ok: false, status: 400, code: "department_required" };
  }
  return { ok: false, status: 403, code: "department_required" };
}

async function ownDraft(req: Request, res: Response): Promise<ConsultationRow | null> {
  const c = await getConsultation(req.params.id);
  if (!c) { fail(res, 404, "not_found"); return null; }
  const me = req.person!.id;
  if (!(await isOwner(me, c))) {
    fail(res, c.status === "draft" ? 404 : 403, c.status === "draft" ? "not_found" : "owner_only"); return null;
  }
  return c;
}

const draftColumns = (content: ConsultationContent) => ({
  title_en: content.title_en, title_te: content.title_te, bill_ref: content.bill_ref, source_url: content.source_url,
  scope_state: content.scope.state, scope_units: JSON.stringify(content.scope.units), opens_at: content.opens_at, closes_at: content.closes_at,
  content_hash: hashContent(content), draft_json: canonicalJson(content),
});

registryRouter.post("/", CREATORS, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const d = await resolveDepartment(me, body);
  if (d.ok === false) return fail(res, d.status, d.code);
  const content = parseContent(body, d.dept, false, now);
  if (isBad(content)) return fail(res, content.status, content.code, content.extra);
  const id = crypto.randomUUID(), columns = draftColumns(content);
  await surveyTx(async (tx, log) => {
    await consultations(tx).insertDraft({ id, creator_pseudonym: consultActor(me), department: d.dept, ...columns, created_at: iso(now) });
    log(me, "consultation.create", "consultation:" + id, { department: d.dept });
  });
  res.status(201).json({ id, status: "draft", version: 1, content_hash: columns.content_hash, department: d.dept, findings: contentFindings(content), ...disclaimer() });
}));

registryRouter.patch("/:id", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await ownDraft(req, res); if (!c) return;
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "draft") return refusal(409, "content_frozen", { status: row.status, hint: "after submission a change is a correction: POST /:id/corrections" });
    const cur = JSON.parse(row.draft_json) as ConsultationContent;
    const body = { ...cur, ...((req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>) };
    const content = parseContent(body, row.department, false, now);
    if (isBad(content)) return refusal(content.status, content.code, content.extra);
    const columns = draftColumns(content);
    await consultations(tx).updateDraft(c.id, columns);
    log(me, "consultation.update", "consultation:" + c.id, { version: row.version + 1 });
    return { version: row.version + 1, hash: columns.content_hash, content };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, status: "draft", version: out.version, content_hash: out.hash, findings: contentFindings(out.content), ...disclaimer() });
}));

registryRouter.post("/:id/submit", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await ownDraft(req, res); if (!c) return;
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "draft") return refusal(409, "not_draft", { status: row.status });
    const content = parseContent(JSON.parse(row.draft_json) as Record<string, unknown>, row.department, true, now);
    if (isBad(content)) return refusal(content.status, content.code, content.extra);
    const findings = contentFindings(content);
    if (findings.some((f) => f.severity === "block")) return refusal(400, "wording_check_failed", { findings });
    const hash = hashContent(content);
    await consultations(tx).addVersion(c.id, { version: row.version, content_json: canonicalJson(content), content_hash: hash, note_en: null, note_te: null, created_at: iso(now) });
    await consultations(tx).markSubmitted(c.id, iso(now), hash);
    await logEvent(tx, c.id, row.registered_at ? "resubmitted" : "registered", { version: row.version, content_hash: hash, department: row.department, bill_ref: content.bill_ref }, now);
    log(me, "consultation.submit", "consultation:" + c.id, { version: row.version, content_hash: hash });
    return { version: row.version, hash, findings };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, status: "in_review", version: out.version, content_hash: out.hash, warnings: out.findings, ...disclaimer() });
}));

// ---- panel ----------------------------------------------------------------------------------------

async function applyCorrection(tx: Db, id: string, corr: CorrectionRow, now: Date): Promise<void> {
  const store = consultations(tx);
  await store.addVersion(id, { version: corr.to_version, content_json: corr.content_json, content_hash: corr.content_hash, note_en: corr.reason_en, note_te: corr.reason_te, created_at: iso(now) });
  await store.setVersion(id, corr.to_version, corr.content_hash);
  await store.decideCorrection(corr.id, "applied", iso(now));
  await logEvent(tx, id, "corrected", { version: corr.to_version, content_hash: corr.content_hash, reason_en: corr.reason_en, reason_te: corr.reason_te }, now);
}

registryRouter.post("/:id/panel/review", requireRole("admin", "survey_panel"), wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const decision = str(req.body?.decision), notes = str(req.body?.notes).trim().slice(0, 1000);
  if (decision !== "approve" && decision !== "reject") return fail(res, 400, "decision_invalid");
  if (decision === "reject" && notes.length < consultationPolicy().panel.min_reject_note_chars) return fail(res, 400, "rejection_needs_notes", { min_chars: consultationPolicy().panel.min_reject_note_chars });
  // target: the registered content (in_review) or a pending correction
  const corrId = str(req.body?.correction_id);
  const targetRefusal = (row: ConsultationRow, corr: CorrectionRow | undefined) => {
    if (corrId) {
      if (!corr) return refusal(404, "correction_not_found");
      if (corr.status !== "pending") return refusal(409, "correction_not_pending", { status: corr.status });
    } else if (row.status !== "in_review") return refusal(409, "not_in_review", { status: row.status });
    return null;
  };
  const early = targetRefusal(c, corrId ? await consultations().correction(c.id, corrId) : undefined);
  if (early) return fail(res, early.status, early.code, early.extra);
  const rp = consultActor(me);
  const conflict = await reviewerConflictAsync(me, rp, c.creator_pseudonym, "government", null, c.department);
  if (conflict) { await auditAsync(me, "consultation.panel.conflict_refused", "consultation:" + c.id, { reason: conflict }); return fail(res, 403, "reviewer_conflict", { reason: conflict }); }
  const out = await surveyTx(async (tx, log) => {
    const store = consultations(tx);
    const row = (await store.lock(c.id))!;
    const corr = corrId ? await store.correction(c.id, corrId) : undefined;
    const late = targetRefusal(row, corr);
    if (late) return late;
    const target = corr ? { version: corr.to_version, hash: corr.content_hash } : { version: row.version, hash: row.content_hash };
    const added = await store.addPanelReview({ id: crypto.randomUUID(), consultation_id: c.id, version: target.version, content_hash: target.hash, reviewer_pseudonym: rp, decision, notes: notes || null, at: iso(now) });
    if (!added) return refusal(409, "already_reviewed");
    await logEvent(tx, c.id, "panel_decision", { decision, version: target.version, correction: !!corr }, now);
    log(me, "consultation.panel.review", "consultation:" + c.id, { decision, version: target.version });
    if (decision === "reject") {
      if (corr) {
        await store.decideCorrection(corr.id, "rejected", iso(now));
        await logEvent(tx, c.id, "correction_rejected", { version: target.version, notes }, now);
        return { result: "correction_rejected", hash: target.hash };
      }
      await store.returnToDraft(c.id);
      await logEvent(tx, c.id, "returned", { version: row.version, notes }, now);
      return { result: "draft", hash: target.hash };
    }
    const n = await store.approvals(c.id, target.hash);
    if (n < consultationPolicy().panel.min_approvals) return { result: corr ? "correction_pending" : "in_review", hash: target.hash };
    if (corr) { await applyCorrection(tx, c.id, corr, now); return { result: "correction_applied", hash: target.hash }; }
    await store.approve(c.id, iso(now));
    await logEvent(tx, c.id, "approved", { version: row.version, content_hash: row.content_hash, approvals: n }, now);
    log("system", "consultation.approve", "consultation:" + c.id, { approvals: n });
    return { result: "approved", hash: target.hash };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, result: out.result, panel: await panelSummary((await getConsultation(c.id))!, out.hash) });
}));

// ---- publish / close -------------------------------------------------------------------------------

registryRouter.post("/:id/publish", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await ownDraft(req, res); if (!c) return;
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "approved") return refusal(409, "not_approved", { status: row.status });
    if (now.getTime() >= Date.parse(row.closes_at)) return refusal(409, "window_closed", { closes_at: row.closes_at });
    await consultations(tx).open(c.id, iso(now));
    await logEvent(tx, c.id, "published", { opens_at: row.opens_at, closes_at: row.closes_at, version: row.version, content_hash: row.content_hash }, now);
    log(me, "consultation.publish", "consultation:" + c.id, {});
    return { opens_at: row.opens_at, closes_at: row.closes_at };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, status: "open", published_at: iso(now), opens_at: out.opens_at, closes_at: out.closes_at, ...disclaimer() });
}));

/** Closes one consultation, once: false when it is not open, approved or in review any more. The reason follows from its status then. */
export async function closeConsultation(id: string, reasonFor: (status: ConsultationRow["status"]) => string, now: Date, actor = "system"): Promise<{ was: ConsultationRow["status"] } | false> {
  return surveyTx(async (tx, log) => {
    const row = await consultations(tx).lock(id);
    if (!row) return false;
    const reason = reasonFor(row.status);
    if (!(await consultations(tx).close(id, iso(now), reason))) return false;
    await logEvent(tx, id, "closed", { reason }, now);
    log(actor, "consultation.close", "consultation:" + id, { reason });
    return { was: row.status };
  });
}

registryRouter.post("/:id/close", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await ownDraft(req, res); if (!c) return;
  if (c.status !== "open") return fail(res, 409, "not_open", { status: c.status });
  if (!(await closeConsultation(c.id, () => "manual", now, me))) return fail(res, 409, "not_open", { status: (await getConsultation(c.id))!.status });
  res.json({ id: c.id, status: "closed", closed_at: iso(now), closing_report: await reportState({ ...c, status: "closed", closed_at: iso(now), close_reason: "manual" }, now), ...disclaimer() });
}));

// ---- corrections and audio review ---------------------------------------------------------------------

registryRouter.post("/:id/corrections", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await ownDraft(req, res); if (!c) return;
  const out = await surveyTx(async (tx, log) => {
    const store = consultations(tx);
    const row = (await store.lock(c.id))!;
    if (row.status === "draft" || row.status === "in_review") return refusal(409, "not_registered_yet", { hint: "edit the draft or wait for the panel" });
    if (row.status === "completed" || await reportRow(c.id, tx)) return refusal(409, "consultation_final");
    if (await store.hasPendingCorrection(c.id)) return refusal(409, "correction_pending");
    const reason_en = trim(req.body?.reason_en, 500), reason_te = trim(req.body?.reason_te, 500) || null;
    if (reason_en.length < lim("min_reason_chars")) return refusal(400, "reason_required", { min_chars: lim("min_reason_chars") });
    const cur = await currentContent(row, tx);
    const upd = Array.isArray(req.body?.clauses) ? (req.body.clauses as Record<string, unknown>[]) : [];
    if (!upd.length) return refusal(400, "no_changes");
    const merged = JSON.parse(JSON.stringify(cur)) as ConsultationContent;
    for (const u of upd) {
      const cl = merged.clauses.find((x) => x.n === Number(u?.n));
      if (!cl) return refusal(400, "clause_not_found", { clause: u?.n });
      for (const k of ["original_text", "original_ref", "summary_en", "summary_te", "audio"] as const) if (u[k] !== undefined) (cl as unknown as Record<string, unknown>)[k] = u[k];
    }
    // re-validate through the same parser (clause set, groups, lengths); corrections keep the registered window and scope
    const parsed = parseContent({ ...merged, opens_at: cur.opens_at, closes_at: new Date(Math.max(Date.parse(cur.closes_at), now.getTime() + 1000)).toISOString() }, row.department, true, new Date(Date.parse(cur.opens_at) - 1));
    if (isBad(parsed)) return refusal(parsed.status, parsed.code, parsed.extra);
    const content: ConsultationContent = { ...parsed, opens_at: cur.opens_at, closes_at: cur.closes_at };
    const findings = contentFindings(content);
    if (findings.some((f) => f.severity === "block")) return refusal(400, "wording_check_failed", { findings });
    const hash = hashContent(content);
    if (hash === row.content_hash) return refusal(400, "no_changes");
    const id = crypto.randomUUID(), to_version = row.version + 1;
    await store.addCorrection({ id, consultation_id: c.id, from_version: row.version, to_version, content_json: canonicalJson(content), content_hash: hash, reason_en, reason_te, creator_pseudonym: consultActor(me), created_at: iso(now) });
    await logEvent(tx, c.id, "correction_proposed", { to_version, content_hash: hash, reason_en, reason_te }, now);
    log(me, "consultation.correction", "consultation:" + c.id, { to_version });
    return { id, to_version, hash, findings };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.status(201).json({ id: out.id, consultation_id: c.id, to_version: out.to_version, content_hash: out.hash, status: "pending", hint: "needs the same panel approvals (POST /:id/panel/review with correction_id)", findings: out.findings });
}));

registryRouter.post("/:id/audio/review", requireRole("admin", "survey_panel"), wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const n = Number(req.body?.clause), group = trim(req.body?.group, lim("max_group_chars"));
  const conflict = await reviewerConflictAsync(me, consultActor(me), c.creator_pseudonym, "government", null, c.department);
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    const a = (await currentContent(row, tx)).clauses.find((x) => x.n === n)?.audio.find((x) => x.group === group);
    if (!a) return refusal(404, "audio_not_found");
    if (a.status !== "recorded" || !a.file_id) return refusal(409, "audio_not_recorded", { hint: "a placeholder has nothing to review; a human recording must exist first" });
    if (conflict) return refusal(403, "reviewer_conflict", { reason: conflict });
    if (await consultations(tx).addAudioReview({ id: crypto.randomUUID(), consultation_id: c.id, clause_n: n, group_key: group, file_id: a.file_id, reviewer_pseudonym: consultActor(me), at: iso(now) })) {
      await logEvent(tx, c.id, "audio_reviewed", { clause: n, group, file_id: a.file_id }, now);
      log(me, "consultation.audio.review", "consultation:" + c.id, { clause: n, group });
    }
    return null;
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ ok: true, clause: n, group, status: "reviewed" });
}));

// ---------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------

/** Closes open consultations at closes_at (unopened ones expire), and flags overdue closing reports once in the public log. Idempotent. */
export async function runConsultationJobs(now: Date = new Date()): Promise<{ closed: number; expired: number; overdue_flagged: number }> {
  let closed = 0, expired = 0;
  for (const c of await consultations().dueToClose(iso(now))) {
    const done = await closeConsultation(c.id, (status) => (status === "open" ? "closes_at" : "expired_unopened"), now);
    if (!done) continue;
    if (done.was === "open") closed++; else expired++;
  }
  let overdue_flagged = 0;
  for (const c of await consultations().closedWithoutExpired()) {
    const st = await reportState(c, now);
    if (!st.overdue || await consultations().hasLog(c.id, "report_overdue")) continue;
    const flagged = await surveyTx(async (tx, log) => {
      await consultations(tx).lock(c.id);
      if (await consultations(tx).hasLog(c.id, "report_overdue")) return false; // another server flagged it meanwhile
      await logEvent(tx, c.id, "report_overdue", { due_at: st.due_at, department: c.department }, now);
      log("system", "consultation.report_overdue", "consultation:" + c.id, { due_at: st.due_at });
      return true;
    });
    if (flagged) overdue_flagged++;
  }
  return { closed, expired, overdue_flagged };
}
