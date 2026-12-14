import type { Db } from "../types";

/**
 * The election commission officer board on the data layer: four work streams, the requirements they carry, budget lines and the poll schedule.
 * Everything here is typed in by the officer. Nothing is seeded except the four empty streams, so no figure or date exists that a person did not enter.
 * Actors appear as keyed pseudonyms. Same SQL on SQLite and MySQL 8.4.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export const STREAM_IDS = ["central", "state", "budget", "schedule"] as const;
export type StreamId = (typeof STREAM_IDS)[number];
export const STREAM_TITLES: Record<StreamId, string> = {
  central: "Central election requirements", state: "State election requirements", budget: "Budget", schedule: "Scheduling and dates",
};
export const STREAM_STATUSES = ["not_started", "in_progress", "blocked", "done"] as const;
export const REQ_STATUSES = ["open", "in_progress", "done", "dropped"] as const;

export interface StreamRow { id: StreamId; title_en: string; owner: string | null; status: string; progress: number; updated_at: string; requirements_open: number; requirements_done: number }
export interface RequirementRow { id: string; scope: "central" | "state"; state: string | null; title: string; detail: string | null; status: string; stream_id: string; created_at: string; updated_at: string }
export interface BudgetRow { id: string; scope: "central" | "state"; state: string | null; label: string; planned_inr: number; spent_inr: number; note: string | null; updated_at: string }
export interface ScheduleRow { id: string; state: string; election: string; phase: string; on_date: string; status: string; source_url: string | null; created_at: string }
export interface LogRow { seq: number; stream_id: string; at: string; actor_id: string; note: string }

const num = (v: unknown) => Number(v ?? 0);

export class EciBoard {
  constructor(private db: Db) {}

  /** Creates the four streams when missing; never changes an existing one. */
  async ensureStreams(atIso: string): Promise<void> {
    for (const id of STREAM_IDS) await this.db.upsert("eci_stream", { id, title_en: STREAM_TITLES[id], owner: null, status: "not_started", progress: 0, updated_at: atIso }, ["id"], "none");
  }
  async streams(): Promise<StreamRow[]> {
    const rows = await this.db.all<Row>("SELECT * FROM eci_stream");
    const counts = await this.db.all<Row>("SELECT stream_id, status, COUNT(*) AS c FROM eci_requirement GROUP BY stream_id, status");
    const order = (id: string) => STREAM_IDS.indexOf(id as StreamId);
    return rows.sort((a, b) => order(a.id) - order(b.id)).map((r) => ({
      id: r.id, title_en: r.title_en, owner: r.owner ?? null, status: r.status, progress: num(r.progress), updated_at: r.updated_at,
      requirements_open: counts.filter((c) => c.stream_id === r.id && (c.status === "open" || c.status === "in_progress")).reduce((n, c) => n + num(c.c), 0),
      requirements_done: counts.filter((c) => c.stream_id === r.id && c.status === "done").reduce((n, c) => n + num(c.c), 0),
    }));
  }
  async stream(id: string): Promise<StreamRow | undefined> { return (await this.streams()).find((s) => s.id === id); }
  async updateStream(id: string, patch: { owner?: string | null; status?: string; progress?: number }, atIso: string): Promise<void> {
    const sets: string[] = ["updated_at = ?"]; const vals: (string | number | null)[] = [atIso];
    if (patch.owner !== undefined) { sets.push("owner = ?"); vals.push(patch.owner); }
    if (patch.status !== undefined) { sets.push("status = ?"); vals.push(patch.status); }
    if (patch.progress !== undefined) { sets.push("progress = ?"); vals.push(patch.progress); }
    await this.db.run(`UPDATE eci_stream SET ${sets.join(", ")} WHERE id = ?`, [...vals, id]);
  }
  /** Account erasure: replaces the writer's pseudonym in the stream log. Safe to run again. */
  async eraseActors(subjects: string[]): Promise<void> {
    for (let i = 0; i < subjects.length; i += 500) {
      const c = subjects.slice(i, i + 500);
      await this.db.run(`UPDATE eci_stream_log SET actor_id = 'erased' WHERE actor_id IN (${c.map(() => "?").join(",")})`, c);
    }
  }
  async addLog(streamId: string, actor: string, note: string, atIso: string): Promise<void> {
    await this.db.run("INSERT INTO eci_stream_log (stream_id, at, actor_id, note) VALUES (?,?,?,?)", [streamId, atIso, actor, note]);
  }
  /** Newest first. */
  async log(streamId: string, limit = 20): Promise<LogRow[]> {
    return (await this.db.all<Row>("SELECT * FROM eci_stream_log WHERE stream_id = ? ORDER BY seq DESC LIMIT ?", [streamId, limit])).map((r) => ({ ...(r as LogRow), seq: num(r.seq) }));
  }

  async addRequirement(r: Omit<RequirementRow, "status" | "updated_at">): Promise<void> {
    await this.db.run("INSERT INTO eci_requirement (id,scope,state,title,detail,status,stream_id,created_at,updated_at) VALUES (?,?,?,?,?,'open',?,?,?)", [r.id, r.scope, r.state, r.title, r.detail, r.stream_id, r.created_at, r.created_at]);
  }
  async requirement(id: string): Promise<RequirementRow | undefined> { return this.db.get<RequirementRow>("SELECT * FROM eci_requirement WHERE id = ?", [id]); }
  async requirements(scope?: string): Promise<RequirementRow[]> {
    return scope ? this.db.all<RequirementRow>("SELECT * FROM eci_requirement WHERE scope = ? ORDER BY created_at, id", [scope]) : this.db.all<RequirementRow>("SELECT * FROM eci_requirement ORDER BY created_at, id");
  }
  async setRequirementStatus(id: string, status: string, atIso: string): Promise<void> { await this.db.run("UPDATE eci_requirement SET status = ?, updated_at = ? WHERE id = ?", [status, atIso, id]); }

  async addBudget(b: Omit<BudgetRow, "spent_inr" | "updated_at">, atIso: string): Promise<void> {
    await this.db.run("INSERT INTO eci_budget_line (id,scope,state,label,planned_inr,spent_inr,note,updated_at) VALUES (?,?,?,?,?,0,?,?)", [b.id, b.scope, b.state, b.label, b.planned_inr, b.note, atIso]);
  }
  async budget(): Promise<BudgetRow[]> {
    return (await this.db.all<Row>("SELECT * FROM eci_budget_line ORDER BY updated_at, id")).map((r) => ({ ...(r as BudgetRow), planned_inr: num(r.planned_inr), spent_inr: num(r.spent_inr) }));
  }
  /** Sets what has been spent; false when the line does not exist. */
  async setSpent(id: string, spent: number, atIso: string): Promise<boolean> {
    return num((await this.db.run("UPDATE eci_budget_line SET spent_inr = ?, updated_at = ? WHERE id = ?", [spent, atIso, id])).changes) > 0;
  }

  async addSchedule(s: Omit<ScheduleRow, "status">): Promise<void> {
    await this.db.run("INSERT INTO eci_schedule_item (id,state,election,phase,on_date,status,source_url,created_at) VALUES (?,?,?,?,?,'proposed',?,?)", [s.id, s.state, s.election, s.phase, s.on_date, s.source_url, s.created_at]);
  }
  async schedule(): Promise<ScheduleRow[]> { return this.db.all<ScheduleRow>("SELECT * FROM eci_schedule_item ORDER BY on_date, id"); }
  async setScheduleStatus(id: string, status: string): Promise<boolean> { return num((await this.db.run("UPDATE eci_schedule_item SET status = ? WHERE id = ?", [status, id])).changes) > 0; }
}
