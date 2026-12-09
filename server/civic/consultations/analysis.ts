/**
 * Aggregates, anti-astroturf analysis, review coverage and the closing-report snapshot (S-35 figures, S-36 a/b/c).
 *
 * Counting rule: ONE feedback row per (person, clause), so a person counts once per clause in every aggregate no matter how many
 * near-identical comments a campaign posts. Clusters are reported to analysts and in the closing report as sizes only; they never
 * add to or subtract from a figure. Aggregates reuse the Pulse Survey publishing helpers (k-suppression with complementary
 * suppression, minority merge, rounding, no live figures: ../surveys/publish).
 */
import crypto from "node:crypto";
import type { Db } from "../../data";
import type { CommentRow } from "../../data/repos/consultations";
import { getUnitAsync } from "../geo/service";
import { surveyTx } from "../surveys/db";
import { accumulate, publishGate, publishTree, policyFromEnv, roundTo } from "../surveys/publish";
import type { AnswerRecord, PublishPolicy } from "../surveys/publish";
import { clusterComments } from "./similarity";
import { consultations, currentContent } from "./registry";
import { STANCES, cfg, consultationPolicy, sha256 } from "./types";
import type { ConsultationRow } from "./types";
import { getCommentReviewer } from "./reviewer";

export interface FeedbackRow {
  id: string; clause_n: number; person_key: string; stance: string; comment: string | null; public_ok: number; mod_verdict: string;
  mandal: string | null; tier: string; created_at: string; updated_at: string;
}

const STANCE_IDS: string[] = [...STANCES];

/** Figures exist only after close + delay (never live), like survey figures. */
export function figuresGate(c: ConsultationRow, now: Date) {
  const closed = c.status === "closed" || c.status === "completed";
  return publishGate({ status: closed ? "closed" : c.status, closeAt: c.closed_at && Date.parse(c.closed_at) < Date.parse(c.closes_at) ? c.closed_at : c.closes_at, topic: "bill", state: c.scope_state, now });
}

/** Names of mandals, each looked up once per figure run. */
function unitLabels() {
  const seen = new Map<string, { en: string; te: string | null }>();
  return async (lgd: string | null): Promise<{ en: string; te: string | null }> => {
    if (!lgd) return { en: "Unassigned", te: null };
    let l = seen.get(lgd);
    if (!l) { const u = await getUnitAsync(lgd); seen.set(lgd, l = { en: u?.name_en ?? lgd, te: u?.name_te ?? null }); }
    return l;
  };
}

async function clauseFigures(c: ConsultationRow, n: number, pol: PublishPolicy, unitLabel: ReturnType<typeof unitLabels>, db?: Db) {
  const recs: AnswerRecord[] = [];
  for (const r of await consultations(db).stanceRows(c.id, n)) {
    const l = await unitLabel(r.mandal);
    recs.push({ path: [{ id: c.scope_state, level: "state" }, { id: r.mandal ?? "unassigned", level: "mandal", label_en: l.en, label_te: l.te }], options: [r.stance], w: 1 });
  }
  const tree = publishTree(accumulate(recs), STANCE_IDS, pol);
  const root = tree.cells.find((x) => x.parent === null);
  return {
    clause: n, published: tree.published && !!root,
    participants: root ? root.n : null,
    stances: root ? root.unweighted.options.map((o) => ({ id: o.id, count: o.count, share: o.share })) : [],
    other: root?.unweighted.other ?? null,
    cells: tree.cells.map((x) => ({ id: x.id, level: x.level, parent: x.parent, label_en: x.label_en, label_te: x.label_te, n: x.n, hidden_children: x.hidden_children, stances: x.unweighted.options, other: x.unweighted.other ?? null })),
    suppressed_reason: tree.published ? null : "fewer_than_k_participants",
    stats: tree.stats,
  };
}

/** Participation and per-clause stance figures with k-suppression and rounding. `null` when the gate is shut. */
export async function buildFigures(c: ConsultationRow, now: Date, env: NodeJS.ProcessEnv = process.env, db?: Db) {
  const gate = figuresGate(c, now);
  if (gate.ok === false) return { published: false as const, reason: gate.reason, due_at: gate.dueAt ?? null };
  const pol = policyFromEnv(env);
  const people = await consultations(db).participants(c.id);
  const tiers = await consultations(db).participantsByTier(c.id);
  const showParticipants = people >= pol.k;
  const tierOk = showParticipants && tiers.length > 0 && tiers.every((t) => t.c >= pol.k);
  const content = await currentContent(c, db);
  const unitLabel = unitLabels();
  const clauses: Awaited<ReturnType<typeof clauseFigures>>[] = [];
  for (const cl of content.clauses) clauses.push(await clauseFigures(c, cl.n, pol, unitLabel, db));
  return {
    published: true as const,
    consultation_id: c.id, version: c.version, content_hash: c.content_hash,
    participation: {
      participants: showParticipants ? roundTo(people, pol.roundTo) : null,
      suppressed: !showParticipants ? "fewer_than_k_participants" : null,
      by_tier: tierOk ? tiers.map((t) => ({ tier: t.tier, participants: roundTo(t.c, pol.roundTo) })) : null,
      by_tier_suppressed: tierOk ? null : "a_tier_cell_is_below_k",
      min_cell: pol.k, rounded_to: pol.roundTo,
    },
    clauses,
    weighted: { applied: false, reason: "no verified reference figures exist for consultation participants (no age or gender is collected); figures are unweighted" },
    counting_rule: "One feedback row per person and clause; near-duplicate comments never add to a count.",
    method_note: `Counts are rounded to a multiple of ${pol.roundTo}; cells with fewer than ${pol.k} participants are hidden and rolled up. Feedback is attributable to the platform account but published only in aggregate. A consultation is a signal, not a referendum.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Anti-astroturf
// ---------------------------------------------------------------------------------------------

export interface ClusterInfo { clause: number; size: number; flagged: boolean; first_at: string; last_at: string; span_seconds: number; representative_id: string; ids: string[] }
function clustersOf(rows: CommentRow[]): ClusterInfo[] {
  const out: ClusterInfo[] = [];
  const byClause = new Map<number, CommentRow[]>();
  for (const r of rows) (byClause.get(r.clause_n) ?? byClause.set(r.clause_n, []).get(r.clause_n)!).push(r);
  for (const [clause, list] of byClause) {
    const at = new Map(list.map((r) => [r.id, r.updated_at]));
    for (const cl of clusterComments(list.map((r) => ({ id: r.id, text: r.comment })), cfg.dupThreshold())) {
      const times = cl.ids.map((i) => at.get(i)!).sort();
      out.push({ clause, size: cl.size, flagged: cl.size >= cfg.clusterFlagMin(), first_at: times[0], last_at: times[times.length - 1], span_seconds: Math.round((Date.parse(times[times.length - 1]) - Date.parse(times[0])) / 1000), representative_id: cl.representative, ids: cl.ids });
    }
  }
  return out.sort((a, b) => b.size - a.size);
}

export async function commentClusters(c: ConsultationRow, db?: Db): Promise<ClusterInfo[]> {
  return clustersOf(await consultations(db).commentRows(c.id, true));
}

export async function antiAstroturf(c: ConsultationRow, db?: Db) {
  const clusters = await commentClusters(c, db);
  const bursts = await consultations(db).burstMinutes(c.id, cfg.burstPerMin());
  const { limited, peak } = await consultations(db).burstTotals(c.id);
  return {
    clusters: clusters.map((x) => ({ clause: x.clause, size: x.size, flagged: x.flagged, first_at: x.first_at, last_at: x.last_at, span_seconds: x.span_seconds })),
    flagged_clusters: clusters.filter((x) => x.flagged).length,
    bursts: bursts.filter((b) => b.n >= cfg.burstPerMin()).map((b) => ({ minute: b.minute, feedback_in_minute: b.n })),
    burst_threshold_per_minute: cfg.burstPerMin(), peak_per_minute: peak,
    rate_limited_requests: limited,
    cluster_similarity_threshold: cfg.dupThreshold(), cluster_flag_min: cfg.clusterFlagMin(),
    counting_rule: "Each person counts once per clause; clustered comments never amplify an aggregate.",
  };
}

// ---------------------------------------------------------------------------------------------
// Review coverage
// ---------------------------------------------------------------------------------------------

export async function reviewCoverage(c: ConsultationRow, db?: Db) {
  const { comments: n, human, machine, roles, machines } = await consultations(db).coverage(c.id);
  const method = [
    `Comments are NOT all read by a person. ${human} of ${n} comments were read by a human reviewer (a sample: one representative per near-duplicate cluster plus a seeded random pick).`,
    machine > 0 ? `${machine} comments were summarised by machine-assisted tooling (${machines.map((m) => m.r).join(", ")}); a machine summary is a triage aid and was not a substitute for human reading.` : "No machine summarisation was used.",
  ].join(" ");
  return {
    comments_total: n, reviewed_by_human: human, machine_summarised: machine, unreviewed: Math.max(0, n - human),
    machine_assisted: machine > 0, method,
    human_reviewer_roles: roles.map((x) => ({ role: x.r, comments_read: x.c })),
    machine_methods: machines.map((x) => ({ method: x.r, comments_summarised: x.c })),
  };
}

/** Suggested human sample: one representative per cluster plus a seeded pick of the rest (the sample is a suggestion, only recorded reads count). */
export async function suggestSample(c: ConsultationRow) {
  const rows = await consultations().commentRows(c.id, false);
  const clusters = await commentClusters(c);
  const inCluster = new Set(clusters.flatMap((x) => x.ids));
  const reps = clusters.map((x) => x.representative_id);
  const rest = rows.filter((r) => !inCluster.has(r.id)).map((r) => ({ id: r.id, k: sha256(c.id + r.id) })).sort((a, b) => (a.k < b.k ? -1 : 1));
  const want = Math.max(consultationPolicy().review_sample.min, Math.ceil(rows.length * consultationPolicy().review_sample.share));
  return { representatives: reps, random: rest.slice(0, Math.max(0, want - reps.length)).map((r) => r.id), target: want };
}

export async function runReviewer(c: ConsultationRow, now: Date): Promise<{ reviewer: string; kind: string; summarised: number; themes: number }> {
  const rv = getCommentReviewer();
  const items = (await consultations().commentRows(c.id, false)).map((r) => ({ id: r.id, clause: r.clause_n, text: r.comment }));
  const out = await rv.review(items);
  const ids = new Set(items.map((i) => i.id));
  const stored = rv.kind !== "machine" ? { s: 0, t: 0 } : await surveyTx(async (tx) => {
    let s = 0, t = 0;
    for (const id of out.summarised_ids ?? []) if (ids.has(id) && await consultations(tx).addMachineItem({ consultation_id: c.id, feedback_id: id, reviewer_name: rv.name, at: now.toISOString() })) s++;
    for (const th of out.themes ?? []) {
      if (!th.label_en || String(th.label_en).length > 200) continue;
      await consultations(tx).addTheme(c.id, { id: crypto.randomUUID(), clause_n: th.clause ?? null, label_en: String(th.label_en).slice(0, 200), label_te: th.label_te ? String(th.label_te).slice(0, 200) : null, source: "reviewer", author_role: "machine:" + rv.name, at: now.toISOString() });
      t++;
    }
    return { s, t };
  });
  return { reviewer: rv.name, kind: rv.kind, summarised: stored.s, themes: stored.t };
}

// ---------------------------------------------------------------------------------------------
// Closing report
// ---------------------------------------------------------------------------------------------

export const themesOf = (id: string, db?: Db) => consultations(db).themes(id);
export const responsesOf = (id: string, db?: Db) => consultations(db).responses(id);

/** Everything the closing report must contain, built fresh. `missing` lists what still blocks publication. */
export async function buildReport(c: ConsultationRow, now: Date, env: NodeJS.ProcessEnv = process.env, db?: Db) {
  const content = await currentContent(c, db);
  const fig = await buildFigures(c, now, env, db);
  const responses = await responsesOf(c.id, db);
  const themes = await themesOf(c.id, db);
  const coverage = await reviewCoverage(c, db);
  const missing: { code: string; clauses?: number[] }[] = [];
  if (fig.published === false) missing.push({ code: "figures_not_yet_publishable:" + fig.reason });
  const noResp = content.clauses.filter((cl) => !responses.some((r) => r.clause_n === cl.n)).map((cl) => cl.n);
  if (noResp.length) missing.push({ code: "department_response_required", clauses: noResp });
  if (coverage.comments_total > 0 && themes.length === 0) missing.push({ code: "themes_required" });
  const snapshot = {
    consultation: { id: c.id, department: c.department, title_en: c.title_en, title_te: c.title_te, bill_ref: c.bill_ref, source_url: c.source_url, version: c.version, content_hash: c.content_hash, opens_at: c.opens_at, closes_at: c.closes_at, closed_at: c.closed_at },
    built_at: now.toISOString(),
    participation: fig.published ? fig.participation : null,
    clauses: content.clauses.map((cl) => ({
      n: cl.n, summary_en: cl.summary_en, summary_te: cl.summary_te,
      figures: fig.published ? fig.clauses.find((x) => x.clause === cl.n) ?? null : null,
      themes: themes.filter((t) => t.clause_n === cl.n).map((t) => ({ label_en: t.label_en, label_te: t.label_te, source: t.source, by: t.author_role })),
      department_response: responses.find((r) => r.clause_n === cl.n) ? (({ kind, text_en, text_te, at }) => ({ kind, text_en, text_te, at }))(responses.find((r) => r.clause_n === cl.n)!) : null,
    })),
    themes: themes.filter((t) => t.clause_n === null).map((t) => ({ label_en: t.label_en, label_te: t.label_te, source: t.source, by: t.author_role })),
    anti_astroturf: await antiAstroturf(c, db),
    review_coverage: coverage,
    method_note: fig.published ? fig.method_note : null,
    signal_not_referendum: true,
  };
  return { snapshot, missing };
}
