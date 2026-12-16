/**
 * Moderation curation (S-142): the held queue with rule-id reasons, versioned lexicon changes with independent review, and the
 * metrics that tell moderators whether the lexicon is too tight (hold rate, false-positive rate, appeal turnaround).
 *
 * Roles: moderator or admin (core roles or the local officer_role stub, via service.isModerator). Reading the queue is itself an
 * audited privileged read. Reasons are rule ids only, never the matched text.
 *
 * Lexicon changes (never applied directly):
 *   propose (add | retire a term in a list)  ->  review by OTHER moderators  ->  applied to the lexicon file, version bumped, changelog
 *   entry written. An add needs CIVIC_LEXICON_ADD_APPROVALS independent approvals (default 1); a retirement weakens moderation, so it
 *   needs CIVIC_LEXICON_RETIRE_APPROVALS (default 2) distinct approvers, none of them the proposer. One rejection closes a proposal.
 *   The changelog stores counts, never person ids.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { auditPrivilegedReadAsync, auditAsync } from "../core";
import { issuesDb } from "../core/asyncBridge";
import { actorPseudonym } from "../core/pseudonyms";
import { LexiconChanges, type ChangeRow } from "../../data/repos/lexiconChanges";
import { IssueReads } from "../../data/repos/issueReads";
import { DbError } from "../../data/types";

/** Moderator ids appear in the issues store only as actor pseudonyms (S-74). */
const changes = () => new LexiconChanges(issuesDb());
import { loadLexicon, lexiconPath, resetLexiconCache, type Lexicon } from "./moderation";
import { HttpError, clock, isModeratorAsync, pageQuery } from "./service";
import { pageOf } from "../../http/paging";
import { sanitizeDescription } from "./public";

const iso = (d: Date) => d.toISOString();
export const addApprovalsNeeded = () => Math.max(1, Number(process.env.CIVIC_LEXICON_ADD_APPROVALS || 1));
export const retireApprovalsNeeded = () => Math.max(1, Number(process.env.CIVIC_LEXICON_RETIRE_APPROVALS || 2));

async function needModerator(actor: string): Promise<void> {
  if (!(await isModeratorAsync(actor))) throw new HttpError(403, "moderator role required");
}

// ---------- held queue ----------
export async function heldQueue(actor: string, q: { status?: string; limit?: number; cursor?: string } = {}, now = clock.now()) {
  await needModerator(actor);
  const status = q.status === "taken_down" ? "taken_down" : q.status === "escalated" ? "escalated" : "held";
  const limit = Math.min(Math.max(Math.floor(Number(q.limit)) || 50, 1), 200);
  const parts = q.cursor ? Buffer.from(String(q.cursor), "base64url").toString("utf8").split("|") : null;
  const rows = await new IssueReads(issuesDb()).heldPage(status, parts?.[0] ? { created: parts[0], id: parts[1] ?? "" } : null, limit + 1);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  await auditPrivilegedReadAsync(actor, "moderation_queue", `list ${status}`);
  const last = page[page.length - 1];
  const m = await computeMetrics({});
  return {
    status, count: page.length, has_more: more,
    metrics: { hold_rate: m.hold_rate, false_positive_rate: m.false_positive_rate, held: m.held, total: m.reports },
    next_cursor: more && last ? Buffer.from(`${last.created_at}|${last.id}`).toString("base64url") : null,
    waiting_hours_oldest: page.length ? Math.round(((now.getTime() - Date.parse(page[0].created_at)) / 3600_000) * 10) / 10 : 0,
    items: page.map(r => ({
      id: r.id, category: r.category, village_lgd: r.village_lgd, created_at: r.created_at, moderation: r.moderation, escalated: !!r.mod_escalated,
      reasons: r.moderation_reason ? String(r.moderation_reason).split(",") : [],
      description_en: sanitizeDescription(r.desc_en), description_te: sanitizeDescription(r.desc_te),
      appeal: r.appeal_id ? { id: r.appeal_id, at: r.appeal_at, reason: sanitizeDescription(r.appeal_reason, 1000) } : null,
    })),
  };
}

// ---------- lexicon ----------
const SIMPLE_LISTS = ["allowCapitalised", "stopAfterTitle"] as const;
const GROUPED_LISTS = ["honorifics", "roleTitles", "personSuffix", "introducers", "accusations", "communityTargeting", "abuse"] as const;
/** Valid list addresses: "abuse.en", "abuse.te", "abuse.translit" (accusations/communityTargeting/abuse only), "allowCapitalised" ... */
export function listAddresses(): string[] {
  const out: string[] = [...SIMPLE_LISTS];
  for (const g of GROUPED_LISTS) { out.push(`${g}.en`, `${g}.te`); if (["accusations", "communityTargeting", "abuse"].includes(g)) out.push(`${g}.translit`); }
  return out;
}
function getList(lx: Lexicon, address: string, create = false): string[] | null {
  const [a, b] = address.split(".");
  const root = lx as unknown as Record<string, unknown>;
  if (!b) return Array.isArray(root[a]) ? (root[a] as string[]) : null;
  const g = root[a] as Record<string, string[]> | undefined;
  if (!g) return null;
  if (!Array.isArray(g[b])) { if (!create) return null; g[b] = []; }
  return g[b];
}
const norm = (t: string) => t.normalize("NFKC").trim().toLowerCase();
/** UUID-shaped identifier of the n-th proposal for one operation, list and normalised term. */
function proposalId(op: string, list: string, term: string, n: number): string {
  const h = createHash("sha256").update(JSON.stringify(["lexicon", op, list, term, n])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function lexiconInfo(actor: string) {
  await needModerator(actor);
  const lx = loadLexicon();
  const counts: Record<string, number> = {};
  for (const a of listAddresses()) counts[a] = getList(lx, a)?.length ?? 0;
  return { version: lx.version, changes: (await listChanges(actor, "pending")).items, changelog: lx.changelog ?? [], list_counts: counts, lists: listAddresses(), approvals_needed: { add: addApprovalsNeeded(), retire: retireApprovalsNeeded() } };
}

const shape = (r: ChangeRow) => ({
  id: r.id, op: r.op, list: r.list, term: r.term, status: r.status, approvals: (JSON.parse(r.approvals) as string[]).length,
  approvals_needed: r.op === "add" ? addApprovalsNeeded() : retireApprovalsNeeded(), note: r.note, created_at: r.created_at, decided_at: r.decided_at, applied_version: r.applied_version,
});

export async function listChanges(actor: string, status?: string, query: Record<string, unknown> = {}) {
  await needModerator(actor);
  // S-277: with `limit` or `cursor` the list is paged (newest first) and `next_cursor` is added; without, the answer is as it was (the newest 200).
  const page = pageQuery(query, "lexicon-changes", ["string", "string"]);
  if (!page) return { items: (await changes().list(status)).map(shape) };
  const cut = pageOf(await changes().listAfter(status, page.after as [string, string] | null, page.limit + 1), page, "lexicon-changes", (r) => [r.created_at, r.id]);
  return { items: cut.rows.map(shape), next_cursor: cut.next_cursor };
}

export async function proposeChange(actor: string, b: { op?: string; list?: string; term?: string; note?: string }, now = clock.now()) {
  await needModerator(actor);
  if (b.op !== "add" && b.op !== "retire") throw new HttpError(400, "op must be add or retire");
  if (!b.list || !listAddresses().includes(b.list)) throw new HttpError(400, "unknown list", { lists: listAddresses() });
  const term = typeof b.term === "string" ? b.term.normalize("NFKC").replace(/\s+/g, " ").trim() : "";
  if (term.length < 2 || term.length > 60 || /[\u0000-\u001f]/.test(term)) throw new HttpError(400, "term must be 2 to 60 characters");
  if (/^\d+$/.test(term) || /@/.test(term)) throw new HttpError(400, "term must be a word or phrase, not a number or address");
  const lx = loadLexicon();
  const list = getList(lx, b.list, false) ?? [];
  const present = list.some(t => norm(t) === norm(term));
  if (b.op === "add" && present) throw new HttpError(409, "term already in the lexicon");
  if (b.op === "retire" && !present) throw new HttpError(404, "term not in that list");
  // The id is derived from the operation, list, term and how many proposals for them were already decided, so two identical proposals
  // arriving together get the same id and the primary key refuses the second. The decided count is read BEFORE the pending check: a
  // proposal decided between the two reads then collides instead of slipping in twice.
  const decided = (await changes().closedTerms(b.op, b.list)).filter(t => norm(t) === norm(term)).length;
  const dup = (await changes().pending(b.op, b.list)).find(r => norm(r.term) === norm(term));
  if (dup) throw new HttpError(409, "an identical proposal is already pending", { id: dup.id });
  const id = proposalId(b.op, b.list, norm(term), decided);
  try {
    await changes().insert({ id, op: b.op, list: b.list, term, proposer_id: actorPseudonym(actor), note: (b.note ?? "").slice(0, 500) || null, created_at: iso(now) });
  } catch (e) {
    if (e instanceof DbError && e.kind === "unique") throw new HttpError(409, "an identical proposal is already pending", { id });
    throw e;
  }
  await auditAsync(actor, "lexicon.propose", `lexicon:${id}`, { op: b.op, list: b.list });
  return { id, status: "pending", approvals_needed: b.op === "add" ? addApprovalsNeeded() : retireApprovalsNeeded() };
}

/**
 * One transaction holds the proposal row, so two reviewers at once cannot both read the same approvals and lose one; applying (the file write) is
 * never retried. The audit entry is written inside it, so a failed audit write leaves the proposal as it was; the lexicon file cannot be rolled
 * back, so it is written only after the entry.
 */
export async function reviewChange(actor: string, id: string, decision: string, now = clock.now()) {
  await needModerator(actor);
  if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "decision must be approve or reject");
  return issuesDb().tx(async (tx) => {
    const store = new LexiconChanges(tx);
    const log = (action: string, meta: Record<string, unknown>) => auditAsync(actor, action, `lexicon:${id}`, meta);
    const r = await store.get(id, true);
    if (!r) throw new HttpError(404, "proposal not found");
    if (r.status !== "pending") throw new HttpError(409, `proposal already ${r.status}`);
    const me = actorPseudonym(actor);
    if (r.proposer_id === me) throw new HttpError(403, "the proposer cannot review their own change", { hint: "independent_review_required" });
    if (decision === "reject") {
      await store.reject(id, me, iso(now));
      await log("lexicon.reject", { op: r.op, list: r.list });
      return { id, status: "rejected" };
    }
    const approvals = JSON.parse(r.approvals) as string[];
    if (approvals.includes(me)) throw new HttpError(409, "you already approved this change");
    approvals.push(me);
    const need = r.op === "add" ? addApprovalsNeeded() : retireApprovalsNeeded();
    if (approvals.length < need) {
      await store.setApprovals(id, approvals);
      await log("lexicon.approve", { op: r.op, list: r.list, have: approvals.length, need });
      return { id, status: "pending", approvals: approvals.length, approvals_needed: need };
    }
    const { version, publish } = prepareChange(r, approvals.length, now);
    await store.markApplied(id, approvals, iso(now), version);
    await log("lexicon.apply", { op: r.op, list: r.list, version });
    publish();
    return { id, status: "applied", version };
  }, { retries: 1 });
}

/** Build the next lexicon (version bumped, changelog entry appended). Nothing is written until publish() (temp file then rename). */
function prepareChange(r: ChangeRow, approvals: number, now: Date): { version: number; publish: () => void } {
  const file = lexiconPath();
  const lx = loadLexicon(file);
  const list = getList(lx, r.list, true)!;
  if (r.op === "add") { if (!list.some(t => norm(t) === norm(r.term))) list.push(r.term); }
  else { const keep = list.filter(t => norm(t) !== norm(r.term)); list.splice(0, list.length, ...keep); }
  const version = (lx.version ?? 0) + 1;
  lx.version = version;
  lx.changelog = [...(lx.changelog ?? []), { version, date: iso(now).slice(0, 10), op: r.op, list: r.list, term: r.term, change_id: r.id, approvals }];
  const publish = () => {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(lx, null, 2) + "\n");
    fs.renameSync(tmp, file);
    resetLexiconCache();
  };
  return { version, publish };
}

// ---------- metrics ----------
const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10; };
const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);

/**
 * hold_rate = issues ever held / issues reported.
 * false_positive_rate = held issues a moderator approved (released) / issues ever held.
 * appeal turnaround = hours from appeal to decision (mean and median over decided appeals), plus the pending count.
 * Window: reports created since `since` (ISO date) when given. Aggregate numbers only.
 */
export async function moderationMetrics(actor: string, q: { since?: string } = {}) {
  await needModerator(actor);
  return computeMetrics(q);
}

async function computeMetrics(q: { since?: string }) {
  const since = typeof q.since === "string" && /^\d{4}-\d{2}-\d{2}/.test(q.since) ? q.since : "";
  const c = await new IssueReads(issuesDb()).moderationCounts(since);
  const hrs = c.appeals.filter(a => a.decided_at).map(a => (Date.parse(a.decided_at!) - Date.parse(a.at)) / 3600_000);
  const byRule: Record<string, number> = {};
  for (const r of c.reasons) for (const rule of r.split(",")) byRule[rule] = (byRule[rule] ?? 0) + 1;
  return {
    since: since || null, lexicon_version: loadLexicon().version,
    reports: c.total, held: c.held, hold_rate: ratio(c.held, c.total),
    approved_after_hold: c.approved, rejected_after_hold: c.rejected, still_waiting: c.waiting, false_positive_rate: ratio(c.approved, c.held),
    appeals: { total: c.appeals.length, decided: hrs.length, pending: c.appeals.length - hrs.length, mean_turnaround_hours: hrs.length ? Math.round((hrs.reduce((s, x) => s + x, 0) / hrs.length) * 10) / 10 : null, median_turnaround_hours: median(hrs) },
    held_by_rule: byRule,
  };
}
