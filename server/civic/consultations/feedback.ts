/**
 * Feedback, public figures and public comments (S-35), with the anti-astroturf controls of S-36 (a).
 *
 *  POST /:id/feedback        auth: {clause, stance, comment?, public_ok?}; one row per (person, clause), editable until close, last edit wins
 *  GET  /:id/mine            auth: the caller's own feedback (all clauses) and eligibility
 *  GET  /:id/figures         public: per-clause aggregates (k-suppressed, rounded), only after close + delay
 *  GET  /:id/comments        public: opted-in comments that passed moderation, location at mandal level only, no name; flagged clusters marked
 *  GET  /:id/comments/held   moderator | admin: held comments with feedback ids (?status=rejected for the rejected ones)
 *  POST /:id/comments/:fid/moderate   moderator | admin: {decision: release | reject | keep_held}; a rejected comment never becomes public
 */
import crypto from "node:crypto";
import { Router } from "express";
import express from "express";
import { auditAsync, requireAuth, requireRole } from "../core";
import { rateAllowAsync } from "../identity/service";
import { assessText } from "../issues/moderation";
import { surveyTx } from "../surveys/db";
import { checkEligibilityAsync, isIneligible } from "../surveys/eligibility";
import { policyFromEnv } from "../surveys/publish";
import type { SurveyForResponse } from "../surveys/source";
import { registryNow } from "../surveys/types";
import type { ScopeUnits } from "../surveys/types";
import { buildFigures, commentClusters, figuresGate } from "./analysis";
import { consultations, currentContent, getConsultation, logEvent, visible } from "./registry";
import { STANCES, UUID, cfg, disclaimer, feedbackKey, fail, isRefusal, iso, lim, netKey, netPrefix, refusal, str, wrap } from "./types";
import type { ConsultationRow, Stance } from "./types";
import { getUnitAsync, type Unit } from "../geo/service";

/** Eligibility reuses the survey rules (adult account, T1+, residence inside the scope, number checks, account age) via a survey-shaped view. */
function eligibility(personId: string, c: ConsultationRow, now: Date) {
  const view: SurveyForResponse = {
    id: c.id, status: c.status === "open" ? "open" : c.status, topic_class: "bill",
    scope: { state: c.scope_state, units: JSON.parse(c.scope_units) as ScopeUnits }, opens_at: c.opens_at, closes_at: c.closes_at, wording_hash: c.content_hash, questions: [],
  };
  return checkEligibilityAsync(personId, view, now);
}

const latinOrTelugu = (t: string): boolean => {
  const letters = [...t].filter((ch) => /\p{L}/u.test(ch));
  if (!letters.length) return true;
  return letters.filter((ch) => /[A-Za-zఀ-౿]/.test(ch)).length / letters.length >= 0.9;
};

export type SubmitResult =
  | { ok: true; clause: number; stance: Stance; edited: boolean; comment_status: "none" | "ok" | "held"; comment_public: boolean }
  | { ok: false; status: number; code: string; extra?: Record<string, unknown> };

/** The whole submission path (also used directly by tests and the 500-comment scenario). `ip` feeds the per-network limit. */
export async function submitFeedback(personId: string, consultationId: string, input: Record<string, unknown>, ip: string | undefined, now: Date = registryNow()): Promise<SubmitResult> {
  const c = await getConsultation(consultationId);
  if (!visible(c)) return { ok: false, status: 404, code: "not_found" };
  if (c.status !== "open") return { ok: false, status: 409, code: c.status === "closed" || c.status === "completed" ? "consultation_closed" : "consultation_not_open", extra: { status: c.status } };
  const t = now.getTime();
  if (t < Date.parse(c.opens_at)) return { ok: false, status: 409, code: "not_yet_open", extra: { opens_at: c.opens_at } };
  if (t >= Date.parse(c.closes_at)) return { ok: false, status: 409, code: "consultation_closed" };
  const content = await currentContent(c);
  const n = Number(input.clause);
  if (!Number.isInteger(n) || !content.clauses.some((x) => x.n === n)) return { ok: false, status: 400, code: "clause_invalid", extra: { clauses: content.clauses.length } };
  const stance = str(input.stance) as Stance;
  if (!(STANCES as readonly string[]).includes(stance)) return { ok: false, status: 400, code: "stance_invalid", extra: { stances: STANCES } };
  let comment: string | null = null;
  if (input.comment !== undefined && input.comment !== null) {
    if (typeof input.comment !== "string") return { ok: false, status: 400, code: "comment_invalid" };
    const text = input.comment.replace(/\r\n/g, "\n").trim();
    if ([...text].length > lim("max_comment_chars")) return { ok: false, status: 400, code: "comment_too_long", extra: { max_chars: lim("max_comment_chars") } };
    if (!latinOrTelugu(text)) return { ok: false, status: 400, code: "comment_language", extra: { hint: "write in English or Telugu" } };
    comment = text || null;
  }
  const el = await eligibility(personId, c, now);
  if (isIneligible(el)) return { ok: false, status: el.status, code: el.code === "survey_not_open" ? "consultation_not_open" : el.code, extra: { message: el.message, ...(el.eligible_from ? { eligible_from: el.eligible_from } : {}) } };

  const prefix = netPrefix(ip), nk = netKey(c.id, prefix), minute = iso(now).slice(0, 16);
  const limitedBump = () => surveyTx((tx) => consultations(tx).bumpBurst(c.id, minute, "limited"));
  if (!(await rateAllowAsync(`consult:p:${c.id}:${personId}`, cfg.perMinPerson(), 60_000, t))) { await limitedBump(); return { ok: false, status: 429, code: "too_many_requests", extra: { scope: "person" } }; }
  if (!(await rateAllowAsync(`consult:n:${c.id}:${prefix}`, cfg.perMinNet(), 60_000, t))) { await limitedBump(); return { ok: false, status: 429, code: "too_many_requests", extra: { scope: "network" } }; }

  let verdict: "none" | "ok" | "hold" = "none", reasons: string[] = [];
  if (comment) { const a = assessText(comment); verdict = a.verdict === "hold" ? "hold" : "ok"; reasons = a.reasons; }
  const publicOk = input.public_ok === true ? 1 : 0;
  const key = feedbackKey(c.id, personId);
  // The row of the consultation is locked, so a close cannot slip between the check and the write, and two writes of one person for one
  // clause run one after the other: one row, the later edit wins.
  const saved = await surveyTx(async (tx) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "open") return refusal(409, "consultation_closed");
    const edited = await consultations(tx).saveFeedback({ id: crypto.randomUUID(), consultation_id: c.id, clause_n: n, person_key: key, stance, comment, public_ok: publicOk, mod_verdict: verdict, mod_reasons: JSON.stringify(reasons), mandal: el.mandal, tier: el.tier, quality: el.quality, net_key: nk, at: iso(now) });
    await consultations(tx).bumpBurst(c.id, minute, "n");
    return { edited };
  });
  if (isRefusal(saved)) return { ok: false, status: saved.status, code: saved.code };
  return { ok: true, clause: n, stance, edited: saved.edited, comment_status: verdict === "none" ? "none" : verdict === "hold" ? "held" : "ok", comment_public: !!publicOk && verdict === "ok" };
}

export const feedbackRouter = Router();
feedbackRouter.use(express.json({ limit: "64kb" }));

feedbackRouter.post("/:id/feedback", requireAuth, wrap(async (req, res) => {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const r = await submitFeedback(req.person!.id, req.params.id, body, req.ip);
  if (r.ok === false) return fail(res, r.status, r.code, r.extra);
  res.status(r.edited ? 200 : 201).json({ ...r, ...disclaimer() });
}));

feedbackRouter.get("/:id/mine", requireAuth, wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const rows = await consultations().ownFeedback(c.id, feedbackKey(c.id, req.person!.id));
  const el = await eligibility(req.person!.id, c, registryNow());
  res.setHeader("Cache-Control", "no-store");
  res.json({
    consultation_id: c.id, editable_until: c.closes_at, eligible: el.ok === true, ineligible: isIneligible(el) ? { code: el.code, message: el.message } : null,
    feedback: rows.map((r) => ({ clause: r.clause_n, stance: r.stance, comment: r.comment, public_ok: !!r.public_ok, comment_status: r.mod_verdict === "none" ? "none" : r.mod_verdict === "hold" ? "held" : "ok", created_at: r.created_at, updated_at: r.updated_at, edits: r.edits })),
    ...disclaimer(),
  });
}));

feedbackRouter.get("/:id/figures", wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  if (!(await rateAllowAsync(`consultpub:fig:${req.ip || "?"}:${c.id}`, 120, 60_000))) return fail(res, 429, "too_many_requests");
  const f = await buildFigures(c, registryNow());
  if (f.published === false) return fail(res, 403, "not_published", { reason: f.reason, due_at: f.due_at });
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.json({ ...f, ...disclaimer() });
}));

feedbackRouter.get("/:id/comments", wrap(async (req, res) => {
  const now = registryNow();
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  if (!(await rateAllowAsync(`consultpub:cm:${req.ip || "?"}:${c.id}`, 60, 60_000))) return fail(res, 429, "too_many_requests");
  const g = figuresGate(c, now);
  if (g.ok === false) return fail(res, 403, "not_published", { reason: g.reason });
  const k = policyFromEnv().k;
  const asked = req.query.clause === undefined ? null : Number(req.query.clause);
  const clauseQ = asked && !Number.isFinite(asked) ? -1 : asked; // no clause has this number; the database takes finite numbers only
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit)) || 50));
  const offset = Math.max(0, Math.floor(Number(req.query.offset)) || 0);
  const rows = await consultations().publicComments(c.id, clauseQ);
  const mandalN = new Map<string, number>();
  for (const r of await consultations().mandalCounts(c.id)) mandalN.set(r.clause_n + "|" + r.mandal, r.n);
  const size = new Map<string, number>();
  for (const cl of await commentClusters(c)) for (const id of cl.ids) size.set(id, cl.size);
  const page = rows.slice(offset, offset + limit);
  const units = new Map<string, Unit | null>();
  for (const r of page) if (r.mandal && !units.has(r.mandal)) units.set(r.mandal, await getUnitAsync(r.mandal));
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.json({
    comments: page.map((r) => {
      const sz = size.get(r.id) ?? 1;
      const u = r.mandal && (mandalN.get(r.clause_n + "|" + r.mandal) ?? 0) >= k ? units.get(r.mandal) : undefined;
      return {
        ref: crypto.createHash("sha256").update(c.id + r.id).digest("hex").slice(0, 12), clause: r.clause_n, stance: r.stance, comment: r.comment,
        location: u ? { level: "mandal", name_en: u.name_en ?? null, name_te: u.name_te ?? null } : null,
        flag: sz >= cfg.clusterFlagMin() ? "near_duplicate" : null, cluster_size: sz > 1 ? sz : null,
      };
    }),
    total: rows.length, next_offset: offset + limit < rows.length ? offset + limit : null,
    note: "Only comments whose author chose to make them public and that passed moderation are listed. No names. Comments marked near_duplicate belong to a cluster of near-identical text and do not add to any count.",
    ...disclaimer(),
  });
}));

/** Moderator queue: comments held by the text check, with the feedback ids the moderate route takes. No author identity is stored on the row. */
feedbackRouter.get("/:id/comments/held", requireRole("moderator", "admin"), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const rejected = str(req.query.status) === "rejected";
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit)) || 100));
  const rows = await consultations().heldComments(c.id, rejected, limit);
  await auditAsync(req.person!.id, "read.sensitive", "consultation:" + c.id + ":held_comments", { purpose: "moderator queue read" });
  res.setHeader("Cache-Control", "private, no-store");
  res.json({
    consultation_id: c.id, status: rejected ? "rejected" : "held",
    comments: rows.map((r) => ({ feedback_id: r.id, clause: r.clause_n, stance: r.stance, comment: r.comment, reasons: JSON.parse(r.mod_reasons) as string[], public_ok: !!r.public_ok, created_at: r.created_at, updated_at: r.updated_at })),
    decisions: ["release", "reject", "keep_held"],
  });
}));

feedbackRouter.post("/:id/comments/:fid/moderate", requireRole("moderator", "admin"), wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const decision = str(req.body?.decision);
  if (decision !== "release" && decision !== "keep_held" && decision !== "reject") return fail(res, 400, "decision_invalid");
  if (!UUID.test(req.params.fid)) return fail(res, 404, "not_found");
  const next = decision === "release" ? "released" : "hold";
  const out = await surveyTx(async (tx, log) => {
    await consultations(tx).lock(c.id);
    const verdict = await consultations(tx).moderationVerdict(c.id, req.params.fid);
    if (!verdict || verdict === "none") return refusal(404, "not_found");
    await consultations(tx).setModeration(req.params.fid, next, decision === "reject");
    await logEvent(tx, c.id, "comment_moderated", { decision }, registryNow());
    log(req.person!.id, "consultation.comment.moderate", "consultation:" + c.id, { decision });
    return null;
  });
  if (isRefusal(out)) return fail(res, out.status, out.code);
  res.json({ ok: true, decision });
}));
