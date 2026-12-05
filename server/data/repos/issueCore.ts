import type { Db } from "../types";

/**
 * The core of the issues store on the data layer (S-251): the issue row, its me-too support, its event log, the neighbour sample that confirms
 * a fix, appeals, moderation decisions and officer rebuttals. Same SQL on SQLite and MySQL 8.4.
 * People appear only as keyed pseudonyms (reporter_id, me-too and sample person_id, appeal person_id, moderation actor_id); this repository never sees a person id.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export interface IssueRow {
  id: string; category: string; desc_en: string | null; desc_te: string | null; photo_ref: string | null; voice_ref: string | null;
  lat: number | null; lon: number | null; village_lgd: string; department: string; status: string; moderation: string; moderation_reason: string | null;
  reporter_id: string; created_at: string; updated_at: string; sla_due: string | null; esc_level: number; jurisdiction_lgd: string | null;
  assigned_officer: string | null; resolved_at: string | null; confirm_deadline: string | null; confirm_basis: string | null;
  gps_enc: string | null; gps_exact_until: string | null; mod_escalated: number; channel: string;
}
export type NewIssue = Pick<IssueRow, "id" | "category" | "desc_en" | "desc_te" | "photo_ref" | "voice_ref" | "lat" | "lon" | "village_lgd" | "department" | "moderation" | "moderation_reason" | "reporter_id" | "created_at" | "sla_due" | "gps_enc" | "gps_exact_until">;
/** The columns a workflow step may change. Anything else is refused, so a caller cannot rewrite the reporter or the text. */
const SETTABLE = new Set(["status", "updated_at", "department", "assigned_officer", "jurisdiction_lgd", "esc_level", "sla_due", "resolved_at", "confirm_deadline", "confirm_basis", "moderation", "mod_escalated"]);
export interface EventContext { status?: string; village_lgd?: string; category?: string; department?: string }

const fix = (r: Row): IssueRow => ({
  ...(r as IssueRow),
  lat: r.lat === null || r.lat === undefined ? null : Number(r.lat), lon: r.lon === null || r.lon === undefined ? null : Number(r.lon),
  esc_level: Number(r.esc_level), mod_escalated: Number(r.mod_escalated),
});

export class IssueCore {
  constructor(private db: Db) {}

  /** One issue. Inside a transaction `lock` holds the row so two workflow steps cannot both act on the same state. */
  async get(id: string, lock = false): Promise<IssueRow | undefined> {
    const sql = "SELECT * FROM issue WHERE id = ?";
    const r = await this.db.get<Row>(lock ? this.db.forUpdate(sql) : sql, [id]);
    return r ? fix(r) : undefined;
  }
  /** Open, visible, non-assisted issues in a village and category: the candidates a new report may be merged into. */
  async openCandidates(village: string, category: string): Promise<IssueRow[]> {
    return (await this.db.all<Row>("SELECT * FROM issue WHERE village_lgd = ? AND category = ? AND moderation = 'ok' AND channel <> 'assisted' AND status IN ('Reported','Verified','Assigned','InProgress','Reopened')", [village, category])).map(fix);
  }
  async insert(i: NewIssue): Promise<void> {
    await this.db.run(`INSERT INTO issue (id,category,desc_en,desc_te,photo_ref,voice_ref,lat,lon,village_lgd,department,status,moderation,moderation_reason,reporter_id,created_at,updated_at,sla_due,jurisdiction_lgd,gps_enc,gps_exact_until)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [i.id, i.category, i.desc_en, i.desc_te, i.photo_ref, i.voice_ref, i.lat, i.lon, i.village_lgd, i.department, "Reported", i.moderation, i.moderation_reason, i.reporter_id, i.created_at, i.created_at, i.sla_due, i.village_lgd, i.gps_enc, i.gps_exact_until]);
  }
  /** Changes only the workflow columns (see SETTABLE). */
  async update(id: string, patch: Record<string, string | number | null>): Promise<void> {
    const cols = Object.keys(patch);
    for (const c of cols) if (!SETTABLE.has(c)) throw new Error(`issue column "${c}" cannot be changed here`);
    if (!cols.length) return;
    await this.db.run(`UPDATE issue SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => patch[c]), id]);
  }

  /** Appends to the public event log (the feed reads it in order). */
  async addEvent(issueId: string, type: string, ctx: EventContext | null, atIso: string): Promise<void> {
    await this.db.run("INSERT INTO issue_event (issue_id,type,status,village_lgd,category,department,at) VALUES (?,?,?,?,?,?,?)",
      [issueId, type, ctx?.status ?? null, ctx?.village_lgd ?? null, ctx?.category ?? null, ctx?.department ?? null, atIso]);
  }

  // ---- me-too support ----
  async hasMeToo(issueId: string, person: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM issue_me_too WHERE issue_id = ? AND person_id = ?", [issueId, person])); }
  async support(issueId: string): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM issue_me_too WHERE issue_id = ?", [issueId]))!.c); }
  /** Records support once per issue and person. Returns false when the same person is already counted (two taps at once count once). */
  async addMeToo(issueId: string, person: string, atIso: string, self: 0 | 1): Promise<boolean> {
    try { await this.db.run("INSERT INTO issue_me_too (issue_id, person_id, at, self) VALUES (?,?,?,?)", [issueId, person, atIso, self]); return true; }
    catch (e) { if ((e as { kind?: string }).kind === "unique") return false; throw e; }
  }
  /** Up to `n` supporters other than the reporter, in random order (the neighbour sample for a confirmation). */
  async randomSupporters(issueId: string, exceptReporter: string, n: number): Promise<string[]> {
    const rnd = this.db.engine === "mysql" ? "RAND()" : "RANDOM()";
    return (await this.db.all<{ person_id: string }>(`SELECT person_id FROM issue_me_too WHERE issue_id = ? AND person_id <> ? ORDER BY ${rnd} LIMIT ?`, [issueId, exceptReporter, n])).map((r) => r.person_id);
  }

  // ---- neighbour sample ----
  async addSample(issueId: string, person: string): Promise<void> { await this.db.upsert("issue_sample", { issue_id: issueId, person_id: person, vote: null }, ["issue_id", "person_id"], "none"); }
  /** Records a sampled neighbour's vote; returns how many rows matched (0 = this person was not sampled). */
  async vote(issueId: string, person: string, vote: string): Promise<number> { return Number((await this.db.run("UPDATE issue_sample SET vote = ? WHERE issue_id = ? AND person_id = ?", [vote, issueId, person])).changes); }

  // ---- appeals ----
  async pendingAppeal(issueId: string): Promise<{ id: string } | undefined> { return this.db.get<{ id: string }>("SELECT id FROM issue_appeal WHERE issue_id = ? AND status = 'pending'", [issueId]); }
  /** An issue's appeals get strictly increasing times (a tie is moved on by a millisecond), so "the latest appeal" means the same on both engines. */
  async insertAppeal(a: { id: string; issue_id: string; person_id: string; reason: string; at: string }): Promise<void> {
    const last = (await this.db.get<{ at: string | null }>("SELECT MAX(at) AS at FROM issue_appeal WHERE issue_id = ?", [a.issue_id]))?.at;
    if (last && last >= a.at) a = { ...a, at: new Date(Date.parse(last) + 1).toISOString() };
    await this.db.run("INSERT INTO issue_appeal (id, issue_id, person_id, reason, status, at, decided_at) VALUES (?,?,?,?,?,?,NULL)", [a.id, a.issue_id, a.person_id, a.reason, "pending", a.at]);
  }
  /** A moderator's decision closes the issue's pending appeal. */
  async closeAppeals(issueId: string, decision: string, atIso: string): Promise<void> { await this.db.run("UPDATE issue_appeal SET status = ?, decided_at = ? WHERE issue_id = ? AND status = 'pending'", [decision, atIso, issueId]); }

  // ---- moderation decisions and rebuttals ----
  async recordModeration(a: { id: string; issue_id: string; actor_id: string; decision: string; note: string | null; reasons: string | null; at: string }): Promise<void> {
    await this.db.run("INSERT INTO moderation_action (id,issue_id,actor_id,decision,note,reasons,at) VALUES (?,?,?,?,?,?,?)", [a.id, a.issue_id, a.actor_id, a.decision, a.note, a.reasons, a.at]);
  }
  async insertRebuttal(r: { id: string; issue_id: string; officer_tag: string; text: string; at: string; author_id: string }): Promise<void> {
    // two responses in the same instant keep the order they arrived in: the later one is moved on by a millisecond
    while (await this.db.get("SELECT 1 AS x FROM officer_rebuttal WHERE issue_id = ? AND at = ?", [r.issue_id, r.at])) r = { ...r, at: new Date(Date.parse(r.at) + 1).toISOString() };
    await this.db.run("INSERT INTO officer_rebuttal (id,issue_id,officer_tag,text,at,author_id) VALUES (?,?,?,?,?,?)", [r.id, r.issue_id, r.officer_tag, r.text, r.at, r.author_id]);
  }
}
