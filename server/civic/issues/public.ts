/**
 * Public, unauthenticated issue outputs (S-139, S-148): categories, public detail, filtered feed and list with cursor pagination,
 * and the bulk export. Everything here is identical for every caller, never carries the reporter id or any personal field, and only
 * covers issues whose moderation state is "ok". Free text is sanitised again on the way out (defence in depth behind moderation).
 */
import { myIssueIdsAsync, reporterPseudonym } from "../core/pseudonyms";
import { ancestorsAsync, electionConstituency, getUnitAsync, villageConstituenciesAsync, type Unit } from "../geo/service";
import { issuesDb } from "../core/asyncBridge";
import { IssueCore, type IssueRow } from "../../data/repos/issueCore";
import { IssueReads } from "../../data/repos/issueReads";
import { CATEGORY_LIST, TRUST_TIERS } from "./categories";
import { HttpError, clock, pageQuery } from "./service";
import { pageFrom } from "../../http/paging";
import type { Db } from "../../data/types";
import { officialReplyFor } from "../representatives/store";
import { assistedVisible } from "../assisted/config";
import { publicReadDb } from "../../data/readonly";
import { sharedLimit } from "../../security";
import type { SharedTake } from "../../shared/rate";

// ---------- categories ----------
export function categoriesPayload() {
  return {
    categories: CATEGORY_LIST.map(c => ({ id: c.id, label_en: c.label_en, label_te: c.label_te, icon: c.icon, ivr_digit: c.ivrDigit, department: c.department, sla_hours: c.slaHours })),
    trust_tiers: TRUST_TIERS.map(t => ({ ...t })),
  };
}

// ---------- sanitising ----------
/** Mask phone numbers, Aadhaar-like numbers and e-mail addresses; drop control characters; cap length. */
export function sanitizeDescription(text: string | null | undefined, max = 2000): string | null {
  if (!text) return null;
  let s = String(text).normalize("NFKC").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁠﻿]/g, "");
  s = s.replace(/[\w.+-]+\s*@\s*[\w-]+(?:\.[\w-]+)+/g, "[hidden]");
  s = s.replace(/(?<!\d)(?:\+?\d[\s-]?){10,13}(?!\d)/g, "[hidden]");
  s = s.replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, "[hidden]");
  return s.slice(0, max).trim() || null;
}

// ---------- place helpers ----------
interface UnitRef { lgd: string; name_en: string; name_te: string | null }
const ref = (u: Unit | undefined | null): UnitRef | null => (u ? { lgd: u.lgd, name_en: u.name_en, name_te: u.name_te } : null);
interface Place { village: UnitRef | null; mandal: UnitRef | null; district: UnitRef | null; constituency: (UnitRef & { ac_no?: number }) | null; ids: Set<string> }
/** Pure: the public place of a village from its ancestor chain and the constituencies it belongs to. */
function placeFrom(chain: Unit[], constituencies: Unit[], now: Date): Place {
  const cons = [...constituencies].sort((a, b) => a.lgd.localeCompare(b.lgd))[0];
  let consRef: Place["constituency"] = null;
  if (cons) {
    consRef = ref(cons);
    try { const ac = electionConstituency(cons.lgd, now); if (ac && consRef) consRef = { ...consRef, ac_no: ac.acNo }; } catch { /* AC link data not available */ }
  }
  return {
    village: ref(chain.find(u => u.level === "village")), mandal: ref(chain.find(u => u.level === "mandal")), district: ref(chain.find(u => u.level === "district")),
    constituency: consRef,
    ids: new Set([...chain.map(u => u.lgd), ...constituencies.map(u => u.lgd)]),
  };
}
/** Resolves a village to its place on the data layer (S-251); results are cached per village for the life of the resolver. */
export function createPlaceResolverAsync(now = clock.now(), db?: Db) {
  const cache = new Map<string, Place>();
  return async (village: string): Promise<Place> => {
    let p = cache.get(village);
    if (!p) cache.set(village, (p = placeFrom(await ancestorsAsync(village, now, db), await villageConstituenciesAsync(village, now, db), now)));
    return p;
  };
}

export interface Filters { q?: string; village?: string; mandal?: string; district?: string; constituency?: string; category?: string; status?: string }
const UNIT_KEYS = ["village", "mandal", "district", "constituency"] as const;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : undefined);
export function parseFilters(q: Record<string, unknown>): Filters {
  const f: Filters = {};
  for (const k of [...UNIT_KEYS, "category", "status", "q"] as const) { const v = str(q[k]); if (v) f[k] = v; }
  return f;
}
/** The unit filters present, as [level, lgd] pairs. */
const unitFilters = (f: Filters) => UNIT_KEYS.flatMap(k => (f[k] ? [[k, f[k]!] as const] : []));
function checkUnit(level: string, u: Unit | null): void {
  if (!u || u.level !== level) throw new HttpError(400, `${level} must be a valid ${level} LGD code`, { field: level });
}
function checkCategory(f: Filters): void {
  if (f.category && !CATEGORY_LIST.some(c => c.id === f.category)) throw new HttpError(400, "unknown category", { categories: CATEGORY_LIST.map(c => c.id) });
}
/** Returns a predicate over village lgd codes, validating each unit filter against its level. */
async function villagePredicate(f: Filters, now: Date) {
  const place = createPlaceResolverAsync(now);
  for (const [k, v] of unitFilters(f)) checkUnit(k, await getUnitAsync(v, now));
  checkCategory(f);
  const wanted = unitFilters(f).map(([, v]) => v);
  return { place, match: async (village: string) => { const p = await place(village); return wanted.every(w => p.ids.has(w)); } };
}
const clampLimit = (n: unknown, def: number, max: number) => Math.min(Math.max(Math.floor(Number(n)) || def, 1), max);

// ---------- detail ----------
const mediaId = (r: string | null) => (r?.startsWith("media:") ? r.slice(6) : null);
export async function publicIssue(id: string, now = clock.now()) {
  const core = new IssueCore(issuesDb()), reads = new IssueReads(issuesDb());
  const i = await core.get(id);
  if (!i || i.moderation !== "ok" || (i.channel === "assisted" && !(await assistedVisible()))) throw new HttpError(404, "issue not found");
  const place = await createPlaceResolverAsync(now)(i.village_lgd);
  const timeline = (await reads.timeline(id)).map(e => ({ type: e.type, status: e.status, at: e.at }));
  const support = await core.support(id);
  const responses = await reads.rebuttalsOf(id);
  return {
    id: i.id, channel: i.channel === "assisted" ? "assisted" : "app", category: i.category, department: i.department, status: i.status,
    village: place.village, mandal: place.mandal, district: place.district, constituency: place.constituency,
    description_en: sanitizeDescription(i.desc_en), description_te: sanitizeDescription(i.desc_te),
    lat: i.lat ?? null, lon: i.lon ?? null, // already rounded to ~100 m at write time
    has_photo: !!i.photo_ref, has_voice: !!i.voice_ref, photo_media_id: mediaId(i.photo_ref), voice_media_id: mediaId(i.voice_ref),
    created_at: i.created_at, updated_at: i.updated_at, sla_due: i.sla_due, resolved_at: i.resolved_at, esc_level: Number(i.esc_level),
    can_appeal: false, // public view; the reporter's own held issue is not public (see GET /issues/mine/:id)
    timeline,
    counts: { support, officer_responses: responses.length },
    officer_responses: responses.map(r => ({ officer_tag: r.officer_tag, text: sanitizeDescription(r.text), at: r.at })),
    official_reply: await publicOfficialReply(id, now), // S-145: one labelled representative reply, shown beside the report; never changes order or counts
  };
}

/** The representative reply with the constituency named; texts pass the same sanitiser as report text. */
async function publicOfficialReply(id: string, now: Date) {
  const r = await officialReplyFor(id, (t) => sanitizeDescription(t, 1000));
  if (!r) return null;
  const u = await getUnitAsync(r.constituency, now);
  return { ...r, constituency: { lgd: r.constituency, name_en: u?.name_en ?? r.constituency, name_te: u?.name_te ?? null } };
}

// ---------- feed with filters ----------
export async function feedPage(q: Record<string, unknown>, now = clock.now()) {
  const f = parseFilters(q);
  const { place, match } = await villagePredicate(f, now);
  const since = Number(q.cursor ?? q.since) || 0;
  const limit = clampLimit(q.limit, 200, 500);
  const reads = new IssueReads(publicReadDb("issues", issuesDb())); // S-268: the optional read-only database (none exists) while it is at most 5 s behind (D8), else the primary
  const byUnit = UNIT_KEYS.some(k => f[k]);
  const events: any[] = [];
  let cursor = since, exhausted = false;
  scan: for (;;) {
    const rows = await reads.feed(cursor, 500);
    if (!rows.length) { exhausted = true; break; }
    for (const r of rows) {
      if (events.length >= limit) break scan;
      cursor = r.seq;
      if (f.category && r.category !== f.category) continue;
      if (f.status && r.status !== f.status) continue;
      if (byUnit && (!r.village_lgd || !(await match(r.village_lgd)))) continue;
      if (!r.village_lgd) { events.push(r); continue; }
      const p = await place(r.village_lgd);
      events.push({ ...r, mandal_lgd: p.mandal?.lgd ?? null, district_lgd: p.district?.lgd ?? null });
    }
    if (rows.length < 500) { exhausted = true; break; }
  }
  const has_more = !exhausted || (await reads.hasEventAfter(cursor));
  return { events, next: cursor, next_cursor: has_more ? cursor : null, has_more };
}

// ---------- list with cursor ----------
const encodeCursor = (created: string, id: string) => Buffer.from(`${created}|${id}`).toString("base64url");
function decodeCursor(c: unknown): { created: string; id: string } | null {
  if (typeof c !== "string" || !c) return null;
  const [created, id] = Buffer.from(c, "base64url").toString("utf8").split("|");
  if (!created || !id) throw new HttpError(400, "invalid cursor");
  return { created, id };
}
/** Validated list query: filters, page size and cursor, and the fixed SQL clauses for the filters the database can apply itself. */
function listQuery(q: Record<string, unknown>, f: Filters, defLimit: number, maxLimit: number) {
  const limit = clampLimit(q.limit, defLimit, maxLimit);
  const cur = decodeCursor(q.cursor);
  const where: string[] = [], params: (string | number)[] = [];
  if (f.category) { where.push("i.category = ?"); params.push(f.category); }
  if (f.status) { where.push("i.status = ?"); params.push(f.status); }
  if (f.village) { where.push("i.village_lgd = ?"); params.push(f.village); }
  if (f.q) { where.push("(lower(i.desc_en) LIKE ? OR i.desc_te LIKE ?)"); params.push(`%${f.q.toLowerCase().replace(/[%_]/g, "")}%`, `%${f.q.replace(/[%_]/g, "")}%`); }
  const sinceCreated = str(q.created_since);
  if (sinceCreated) { where.push("i.created_at >= ?"); params.push(sinceCreated); }
  return { limit, cur, where, params, needFilter: UNIT_KEYS.some(k => f[k] && k !== "village") };
}
function listResult(out: any[], more: boolean, cur: { created: string; id: string } | null) {
  if (more) out.pop(); // the extra row only proved there is a next page
  const lastRow = out[out.length - 1];
  return { out, more, last: lastRow ? { created: lastRow.created_at as string, id: lastRow.id as string } : cur };
}

async function pageIssues(q: Record<string, unknown>, now: Date, defLimit: number, maxLimit: number) {
  const f = parseFilters(q);
  const { place, match } = await villagePredicate(f, now);
  const { limit, cur, where, params, needFilter } = listQuery(q, f, defLimit, maxLimit);
  const reads = new IssueReads(publicReadDb("issues", issuesDb()));
  const out: any[] = [];
  let pos = cur, more = false;
  // S-274: without a filter applied here, a page needs only its rows and one to tell whether more follow (500 capped the list at a quarter of the rate)
  const batch = needFilter ? 500 : Math.min(500, limit + 1);
  scan: for (;;) {
    const rows = await reads.publicList(where, params, pos, batch);
    for (const r of rows) {
      pos = { created: r.created_at, id: r.id };
      if (needFilter && !(await match(r.village_lgd))) continue;
      out.push(r);
      if (out.length > limit) { more = true; break scan; }
    }
    if (rows.length < batch) break;
  }
  return { ...listResult(out, more, cur), place };
}

export async function listIssues(q: Record<string, unknown>, now = clock.now()) {
  const { out, last, more, place } = await pageIssues(q, now, 50, 100);
  const items = [];
  for (const r of out) {
    const p = await place(r.village_lgd);
    items.push({
      id: r.id, category: r.category, department: r.department, status: r.status,
      village: p.village, mandal: p.mandal, district: p.district, constituency: p.constituency,
      snippet: (sanitizeDescription(r.desc_en ?? r.desc_te, 160)) ?? null, snippet_te: sanitizeDescription(r.desc_te, 160),
      lat: r.lat, lon: r.lon, has_photo: !!r.photo_ref, support: r.support,
      created_at: r.created_at, updated_at: r.updated_at, resolved_at: r.resolved_at,
    });
  }
  const next_cursor = more && last ? encodeCursor(last.created, last.id) : null;
  return { items, next_cursor, has_more: more };
}

// ---------- bulk export ----------
export const EXPORT_COLUMNS = ["id", "category", "department", "status", "village_lgd", "mandal_lgd", "district_lgd", "constituency_lgd", "created_at", "updated_at", "resolved_at", "support", "esc_level"] as const;
export const exportMaxRows = () => Number(process.env.CIVIC_EXPORT_MAX_ROWS || 10000);
export const exportPerHour = () => Number(process.env.CIVIC_EXPORT_PER_HOUR || 20);

/** Fixed-window limiter for the export (per client address; the response itself never depends on who asks). */
const exportHits = new Map<string, { start: number; n: number }>();
export function exportRateAllow(key: string, nowMs = Date.now()): { ok: boolean; retryAfterSec: number } {
  const w = 3_600_000, h = exportHits.get(key);
  if (!h || nowMs - h.start >= w) { exportHits.set(key, { start: nowMs, n: 1 }); if (exportHits.size > 5000) for (const [k, v] of exportHits) if (nowMs - v.start >= w) exportHits.delete(k); return { ok: true, retryAfterSec: 0 }; }
  if (h.n >= exportPerHour()) return { ok: false, retryAfterSec: Math.ceil((w - (nowMs - h.start)) / 1000) };
  h.n++;
  return { ok: true, retryAfterSec: 0 };
}
/**
 * The same limit across several servers (S-264): a request this server's window admits must also get a token from the shared bucket, when a
 * shared store is configured. The address is stored only as a keyed hash; without an answer from the store this server's window decides alone.
 */
let exportShared: SharedTake | undefined;
export async function exportRateAllowAsync(key: string, nowMs = Date.now()): Promise<{ ok: boolean; retryAfterSec: number }> {
  const local = exportRateAllow(key, nowMs);
  if (!local.ok || exportPerHour() <= 0) return local;
  exportShared ??= sharedLimit("issue-export", exportPerHour(), exportPerHour() / 3600);
  const take = await exportShared?.(key, nowMs);
  return take && !take.ok ? { ok: false, retryAfterSec: take.retryAfterSeconds } : local;
}
export function resetExportRate(): void { exportHits.clear(); exportShared = undefined; }

const exportRow = (r: any, p: Place) => ({
  id: r.id, category: r.category, department: r.department, status: r.status,
  village_lgd: r.village_lgd, mandal_lgd: p.mandal?.lgd ?? null, district_lgd: p.district?.lgd ?? null, constituency_lgd: p.constituency?.lgd ?? null,
  created_at: r.created_at, updated_at: r.updated_at, resolved_at: r.resolved_at ?? null, support: Number(r.support), esc_level: Number(r.esc_level),
});

export async function exportRowsAsync(q: Record<string, unknown>, now = clock.now()) {
  const { out, last, more, place } = await pageIssues(q, now, exportMaxRows(), exportMaxRows());
  const rows = [];
  for (const r of out) rows.push(exportRow(r, await place(r.village_lgd)));
  return { rows, next_cursor: more && last ? encodeCursor(last.created, last.id) : null };
}

const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows: Record<string, unknown>[]) => [EXPORT_COLUMNS.join(","), ...rows.map(r => EXPORT_COLUMNS.map(c => csvCell(r[c])).join(","))].join("\n") + "\n";
export const toNdjson = (rows: Record<string, unknown>[]) => rows.map(r => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");

// ---------- owner view (S-157): GET /issues/mine, GET /issues/mine/:id ----------
// The issues store holds only keyed pseudonyms, so ownership is resolved through the identity-store link ledger (myIssueIds) and then CONFIRMED
// against the per-issue reporter pseudonym: a person who only supported ("me too") or was sampled on someone else's issue never sees it here.
// The view carries the person's own text, the moderation state and a coarse reason CLASS (never the lexicon rule ids, never moderator identities
// or notes), and whether an appeal can be filed. Nothing about any other person.

export type ModerationClass = "personal_information" | "names_a_person" | "abusive_or_targeting" | "needs_manual_check" | "other";
const CLASS_OF: Record<string, ModerationClass> = {
  personal_identifier: "personal_information",
  honorific_name: "names_a_person", role_named: "names_a_person", person_suffix: "names_a_person", introduces_name: "names_a_person", possible_full_name: "names_a_person",
  title_case_text: "names_a_person", accusation_with_person: "names_a_person", accusation: "names_a_person",
  community_targeting: "abusive_or_targeting", abusive_language: "abusive_or_targeting",
  lexicon_unavailable: "needs_manual_check", unsupported_script: "needs_manual_check", unsupported_or_obfuscated_text: "needs_manual_check",
};
/** Collapse the comma-separated rule ids of a hold into the classes shown to the reporter (most serious first, no duplicates). */
export function moderationClasses(reasons: string | null | undefined): ModerationClass[] {
  const order: ModerationClass[] = ["personal_information", "names_a_person", "abusive_or_targeting", "needs_manual_check", "other"];
  const got = new Set<ModerationClass>();
  for (const r of String(reasons ?? "").split(",").map(x => x.trim()).filter(Boolean)) got.add(CLASS_OF[r] ?? "other");
  return order.filter(c => got.has(c));
}

type PlaceResolver = ReturnType<typeof createPlaceResolverAsync>;
async function ownedRows(personId: string, only?: string): Promise<IssueRow[]> {
  const ids = [...new Set(await myIssueIdsAsync(personId))].filter(id => !only || id === only);
  const core = new IssueCore(issuesDb());
  const out: IssueRow[] = [];
  for (const id of ids) {
    const i = await core.get(id);
    if (i && i.reporter_id === reporterPseudonym(id, personId)) out.push(i); // reported by this person (not merely supported)
  }
  return out;
}
async function appealState(issueId: string) {
  const rows = await new IssueReads(issuesDb()).appealsOf(issueId);
  const latest = rows[0];
  return { pending: rows.some(r => r.status === "pending"), count: rows.length, latest: latest ? { status: latest.status === "pending" ? "pending" : latest.status === "release" ? "approved" : latest.status === "takedown" ? "rejected" : latest.status, at: latest.at, decided_at: latest.decided_at } : null };
}
async function ownerBase(i: IssueRow, place: PlaceResolver) {
  const ap = await appealState(i.id);
  const state = i.moderation === "ok" ? "ok" : i.moderation === "held" ? "held" : "taken_down";
  const p = await place(i.village_lgd);
  return {
    id: i.id, category: i.category, department: i.department, status: i.status, moderation: state,
    moderation_classes: state === "ok" ? [] : moderationClasses(i.moderation_reason),
    escalated: state !== "ok" && !!i.mod_escalated,
    can_appeal: state !== "ok" && !ap.pending,
    appeal: ap.latest ? { status: ap.latest.status, at: ap.latest.at, decided_at: ap.latest.decided_at, count: ap.count } : null,
    village: p.village, mandal: p.mandal, district: p.district,
    description_en: i.desc_en ?? null, description_te: i.desc_te ?? null,
    created_at: i.created_at, updated_at: i.updated_at,
  };
}

/** The caller's own reports (visible, held and taken down), newest first. */
export async function myReports(personId: string, now = clock.now(), query: Record<string, unknown> = {}) {
  // S-277: with `limit` or `cursor` the list is paged (the same newest-first order) and `next_cursor` is added; without, every report of the caller is sent as before.
  const page = pageQuery(query, "my-issues", ["string", "string"]);
  const place = createPlaceResolverAsync(now);
  const core = new IssueCore(issuesDb());
  const items = [];
  const owned = (await ownedRows(personId)).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
  const cut = page ? pageFrom(owned, page, "my-issues", (i) => [i.created_at, i.id], "desc") : null;
  for (const i of cut ? cut.rows : owned) {
    const { description_en, description_te, ...rest } = await ownerBase(i, place);
    const text = description_en ?? description_te ?? "";
    items.push({ ...rest, snippet: text.length > 160 ? text.slice(0, 157) + "..." : text, support: await core.support(i.id) });
  }
  items.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
  return { items, ...(cut ? { next_cursor: cut.next_cursor } : {}) };
}

/** One of the caller's own reports in full. 404 for anything the caller did not report (never says whether it exists). */
export async function myReport(personId: string, id: string, now = clock.now()) {
  const i = (await ownedRows(personId, id))[0];
  if (!i) throw new HttpError(404, "no report of yours with that id");
  const reads = new IssueReads(issuesDb());
  const base = await ownerBase(i, createPlaceResolverAsync(now));
  const timeline = (await reads.timeline(id)).map(e => ({ type: e.type, status: e.status, at: e.at }));
  const responses = base.moderation === "ok" ? await reads.rebuttalsOf(id) : [];
  return {
    ...base,
    lat: i.lat ?? null, lon: i.lon ?? null, sla_due: i.sla_due, resolved_at: i.resolved_at, esc_level: Number(i.esc_level),
    has_photo: !!i.photo_ref, has_voice: !!i.voice_ref, photo_media_id: mediaId(i.photo_ref), voice_media_id: mediaId(i.voice_ref),
    timeline,
    counts: { support: await new IssueCore(issuesDb()).support(id), officer_responses: responses.length },
    officer_responses: responses.map(r => ({ officer_tag: r.officer_tag, text: sanitizeDescription(r.text), at: r.at })),
  };
}
