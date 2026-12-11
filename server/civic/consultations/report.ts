/**
 * Analyst tools and the MANDATORY closing report (S-36). Routes (under /api/v1/civic/consultations):
 *
 *  GET  /:id/analyst                       staff: flags, clusters (size, window, representative; comment text of the representative), coverage, suggested sample
 *  POST /:id/review/comments               staff: {feedback_ids: []} record that a human read these comments
 *  POST /:id/review/run                    staff: run the installed CommentReviewer (the default is a no-op: nothing is summarised)
 *  POST /:id/themes                        staff: {label_en, label_te?, clause?} human-entered theme
 *  GET  /:id/closing-report                public once published (404 report_not_published with due_at / overdue otherwise)
 *  GET  /:id/closing-report/preview        staff: what a report would say now, with the list of what still blocks publication
 *  POST /:id/closing-report/responses      officer of the department: {clause, kind: response|no_change, text_en, text_te?}
 *  POST /:id/closing-report/publish        panel (admin | survey_panel): refuses without a department response per clause
 *  POST /:id/complete                      owner: refuses (409 closing_report_required) unless the closing report is published
 */
import crypto from "node:crypto";
import { Router } from "express";
import express from "express";
import { auditAsync, canonicalJson, hasRoleAsync, requireAuth, requireRole } from "../core";
import { surveyTx } from "../surveys/db";
import { reviewerConflictAsync } from "../surveys/panel";
import { registryNow } from "../surveys/types";
import { antiAstroturf, buildReport, commentClusters, reviewCoverage, runReviewer, suggestSample, themesOf } from "./analysis";
import { consultations, currentContent, getConsultation, isOwner, logEvent, officerDepartment, reportRow, reportState, staffRole, visible } from "./registry";
import { consultActor, disclaimer, fail, isRefusal, iso, lim, refusal, sha256, str, trim, wrap } from "./types";
import type { ConsultationRow } from "./types";

export const reportRouter = Router();
reportRouter.use(express.json({ limit: "64kb" }));

/** Loads a consultation for a staff action; sends the failure itself. */
async function staffCtx(req: express.Request, res: express.Response, roles?: ("admin" | "officer" | "moderator" | "panel")[]): Promise<{ c: ConsultationRow; role: "admin" | "officer" | "moderator" | "panel" } | null> {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) { fail(res, 404, "not_found"); return null; }
  const role = await staffRole(req.person!.id, c);
  if (!role || (roles && !roles.includes(role))) { fail(res, 403, "forbidden"); return null; }
  return { c, role };
}

reportRouter.get("/:id/analyst", requireAuth, wrap(async (req, res) => {
  const s = await staffCtx(req, res); if (!s) return;
  const clusters = await commentClusters(s.c);
  const text = new Map((await consultations().commentRows(s.c.id, true)).map((r) => [r.id, r.comment]));
  await auditAsync(req.person!.id, "consultation.analyst.read", "consultation:" + s.c.id, {});
  res.setHeader("Cache-Control", "no-store");
  res.json({
    consultation_id: s.c.id, flags: await antiAstroturf(s.c),
    // a cluster is ONE item for the analyst: a count, the window and the representative text; the other copies are not listed
    clusters: clusters.map((x) => ({ clause: x.clause, size: x.size, flagged: x.flagged, first_at: x.first_at, last_at: x.last_at, span_seconds: x.span_seconds, representative: { feedback_id: x.representative_id, text: text.get(x.representative_id) ?? null } })),
    coverage: await reviewCoverage(s.c), suggested_sample: await suggestSample(s.c), themes: await themesOf(s.c.id), ...disclaimer(),
  });
}));

reportRouter.post("/:id/review/comments", requireAuth, wrap(async (req, res) => {
  const s = await staffCtx(req, res); if (!s) return;
  if (await reportRow(s.c.id)) return fail(res, 409, "report_published");
  const ids = Array.isArray(req.body?.feedback_ids) ? (req.body.feedback_ids as unknown[]).map(str).filter(Boolean).slice(0, 500) : [];
  if (!ids.length) return fail(res, 400, "feedback_ids_required");
  const now = registryNow();
  const out = await surveyTx(async (tx, log) => {
    const store = consultations(tx);
    await store.lock(s.c.id);
    if (await reportRow(s.c.id, tx)) return refusal(409, "report_published");
    let recorded = 0;
    for (const id of ids) {
      if (!(await store.hasComment(s.c.id, id))) continue;
      if (await store.addCommentReview({ id: crypto.randomUUID(), consultation_id: s.c.id, feedback_id: id, reviewer_pseudonym: consultActor(req.person!.id), reviewer_role: s.role, at: iso(now) })) recorded++;
    }
    log(req.person!.id, "consultation.review.comments", "consultation:" + s.c.id, { recorded });
    return { recorded };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code);
  res.json({ recorded: out.recorded, coverage: await reviewCoverage(s.c) });
}));

reportRouter.post("/:id/review/run", requireAuth, wrap(async (req, res) => {
  const s = await staffCtx(req, res, ["admin", "officer"]); if (!s) return;
  if (await reportRow(s.c.id)) return fail(res, 409, "report_published");
  const r = await runReviewer(s.c, registryNow());
  await auditAsync(req.person!.id, "consultation.review.run", "consultation:" + s.c.id, { reviewer: r.reviewer, summarised: r.summarised });
  res.json({ ...r, coverage: await reviewCoverage(s.c), note: r.kind === "none" ? "No machine reviewer is installed: nothing was summarised." : undefined });
}));

reportRouter.post("/:id/themes", requireAuth, wrap(async (req, res) => {
  const s = await staffCtx(req, res, ["admin", "officer", "moderator"]); if (!s) return;
  if (await reportRow(s.c.id)) return fail(res, 409, "report_published");
  const label_en = trim(req.body?.label_en, lim("max_theme_chars") + 1), label_te = trim(req.body?.label_te, lim("max_theme_chars") + 1) || null;
  if (label_en.length < 3 || label_en.length > lim("max_theme_chars") || (label_te && label_te.length > lim("max_theme_chars"))) return fail(res, 400, "theme_invalid");
  let clause: number | null = null;
  if (req.body?.clause !== undefined && req.body?.clause !== null) {
    clause = Number(req.body.clause);
    if (!(await currentContent(s.c)).clauses.some((x) => x.n === clause)) return fail(res, 400, "clause_invalid");
  }
  const id = crypto.randomUUID();
  const out = await surveyTx(async (tx) => {
    await consultations(tx).lock(s.c.id);
    if (await reportRow(s.c.id, tx)) return refusal(409, "report_published");
    await consultations(tx).addTheme(s.c.id, { id, clause_n: clause, label_en, label_te, source: "human", author_role: s.role, at: iso(registryNow()) });
    return null;
  });
  if (isRefusal(out)) return fail(res, out.status, out.code);
  res.status(201).json({ id, clause, label_en, label_te, source: "human" });
}));

reportRouter.get("/:id/closing-report", wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const r = await reportRow(c.id);
  if (!r) return fail(res, 404, "report_not_published", { closing_report: await reportState(c, registryNow()) });
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.json({ report: JSON.parse(r.snapshot_json), snapshot_hash: r.snapshot_hash, published_at: r.published_at, hash_algorithm: "sha256(canonical JSON of report)", ...disclaimer() });
}));

reportRouter.get("/:id/closing-report/preview", requireAuth, wrap(async (req, res) => {
  const s = await staffCtx(req, res); if (!s) return;
  if (s.c.status !== "closed" && s.c.status !== "completed") return fail(res, 409, "not_closed", { status: s.c.status });
  const b = await buildReport(s.c, registryNow());
  res.setHeader("Cache-Control", "no-store");
  res.json({ ...b, closing_report: await reportState(s.c, registryNow()) });
}));

reportRouter.post("/:id/closing-report/responses", requireAuth, wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  const me = req.person!.id, d = await officerDepartment(me);
  if (!d || d.trim().toLowerCase() !== c.department.trim().toLowerCase() || !(await hasRoleAsync(me, "officer"))) return fail(res, 403, "department_officer_required");
  if (c.status !== "closed") return fail(res, 409, "not_closed", { status: c.status });
  if (await reportRow(c.id)) return fail(res, 409, "report_published");
  const n = Number(req.body?.clause), kind = str(req.body?.kind);
  if (!(await currentContent(c)).clauses.some((x) => x.n === n)) return fail(res, 400, "clause_invalid");
  if (kind !== "response" && kind !== "no_change") return fail(res, 400, "kind_invalid", { kinds: ["response", "no_change"] });
  const text_en = trim(req.body?.text_en, 1500), text_te = trim(req.body?.text_te, 1500) || null;
  if (text_en.length < lim("min_response_chars")) return fail(res, 400, kind === "no_change" ? "reasons_required" : "response_required", { min_chars: lim("min_response_chars") });
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "closed") return refusal(409, "not_closed", { status: row.status });
    if (await reportRow(c.id, tx)) return refusal(409, "report_published");
    await consultations(tx).saveResponse({ id: crypto.randomUUID(), consultation_id: c.id, clause_n: n, kind, text_en, text_te, author_pseudonym: consultActor(me), at: iso(registryNow()) });
    log(me, "consultation.report.response", "consultation:" + c.id, { clause: n, kind });
    return null;
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ ok: true, clause: n, kind });
}));

reportRouter.post("/:id/closing-report/publish", requireRole("admin", "survey_panel"), wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return fail(res, 404, "not_found");
  if (c.status !== "closed") return fail(res, 409, "not_closed", { status: c.status });
  if (await reportRow(c.id)) return fail(res, 409, "report_published");
  const conflict = await reviewerConflictAsync(me, consultActor(me), c.creator_pseudonym, "government", null, c.department);
  if (conflict) return fail(res, 403, "reviewer_conflict", { reason: conflict });
  // Built and stored under the lock of the consultation: what a department or a reviewer adds at the same moment is in the report or refused.
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status !== "closed") return refusal(409, "not_closed", { status: row.status });
    if (await reportRow(c.id, tx)) return refusal(409, "report_published");
    const b = await buildReport(row, now, process.env, tx);
    if (b.missing.length) return refusal(409, "closing_report_incomplete", { missing: b.missing });
    const json = canonicalJson(b.snapshot), hash = sha256(json);
    await consultations(tx).addReport(c.id, { snapshot_json: json, snapshot_hash: hash, publisher_pseudonym: consultActor(me), published_at: iso(now) });
    await logEvent(tx, c.id, "report_published", { snapshot_hash: hash }, now);
    log(me, "consultation.report.publish", "consultation:" + c.id, { snapshot_hash: hash });
    return { hash };
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, published: true, snapshot_hash: out.hash, published_at: iso(now) });
}));

reportRouter.post("/:id/complete", requireAuth, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await getConsultation(req.params.id);
  if (!c || c.status === "draft") return fail(res, 404, "not_found");
  if (!(await isOwner(me, c))) return fail(res, 403, "owner_only");
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (row.status === "completed") return refusal(409, "already_completed");
    if (row.status !== "closed") return refusal(409, "not_closed", { status: row.status });
    if (!(await reportRow(c.id, tx))) return refusal(409, "closing_report_required", { closing_report: await reportState(row, now, tx), hint: "a consultation cannot be completed without a published closing report" });
    await consultations(tx).complete(c.id, iso(now));
    await logEvent(tx, c.id, "completed", {}, now);
    log(me, "consultation.complete", "consultation:" + c.id, {});
    return null;
  });
  if (isRefusal(out)) return fail(res, out.status, out.code, out.extra);
  res.json({ id: c.id, status: "completed", completed_at: iso(now) });
}));
