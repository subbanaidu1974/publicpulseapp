import { DbError, type Db } from "../types";

/**
 * Broadcast polls on the data layer (S-252). Survey store: poll rows, per-option counters and one keyed pseudonym per (poll, account) saying
 * "answered". The one-answer rule is the primary key of bpoll_done, not a read before the write. Same SQL on SQLite and MySQL 8.4.
 */
export interface PollRow {
  id: string; title_en: string; title_te: string | null; intro_en: string | null; intro_te: string | null; questions_json: string; status: string;
  opened_at: string; closes_at: string | null; closed_at: string | null;
}
export interface NewPoll {
  id: string; title_en: string; title_te: string | null; intro_en: string | null; intro_te: string | null; questions_json: string;
  created_by_pseudonym: string; opened_at: string; closes_at: string | null;
}

const COLS = "id, title_en, title_te, intro_en, intro_te, questions_json, status, opened_at, closes_at, closed_at";

export class BroadcastStore {
  constructor(private db: Db) {}
  /** Closes polls whose end time passed. Looks first, so the usual read-only request takes no write lock. */
  async closeDue(at: string): Promise<number> {
    if (!(await this.db.get("SELECT 1 AS x FROM bpoll_polls WHERE status = 'open' AND closes_at IS NOT NULL AND closes_at <= ? LIMIT 1", [at]))) return 0;
    return (await this.db.run("UPDATE bpoll_polls SET status = 'closed', closed_at = ? WHERE status = 'open' AND closes_at IS NOT NULL AND closes_at <= ?", [at, at])).changes;
  }
  get(id: string): Promise<PollRow | undefined> { return this.db.get<PollRow>(`SELECT ${COLS} FROM bpoll_polls WHERE id = ?`, [id]); }
  /** The row, locked until the surrounding transaction ends. */
  lock(id: string): Promise<PollRow | undefined> { return this.db.get<PollRow>(this.db.forUpdate(`SELECT ${COLS} FROM bpoll_polls WHERE id = ?`), [id]); }
  openAt(at: string): Promise<PollRow[]> { return this.db.all<PollRow>(`SELECT ${COLS} FROM bpoll_polls WHERE status = 'open' AND opened_at <= ? ORDER BY opened_at, id`, [at]); }
  async openCount(): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM bpoll_polls WHERE status = 'open'"))!.c); }
  recentIds(limit = 100): Promise<{ id: string }[]> { return this.db.all<{ id: string }>("SELECT id FROM bpoll_polls ORDER BY opened_at DESC LIMIT ?", [limit]); }
  /** The poll and a zero counter for every option; run inside a transaction. */
  async insert(p: NewPoll, optionsPerQuestion: number[]): Promise<void> {
    await this.db.run("INSERT INTO bpoll_polls (id, title_en, title_te, intro_en, intro_te, questions_json, status, created_by_pseudonym, opened_at, closes_at) VALUES (?,?,?,?,?,?, 'open', ?,?,?)",
      [p.id, p.title_en, p.title_te, p.intro_en, p.intro_te, p.questions_json, p.created_by_pseudonym, p.opened_at, p.closes_at]);
    for (let q = 0; q < optionsPerQuestion.length; q++) for (let o = 0; o < optionsPerQuestion[q]; o++) await this.db.run("INSERT INTO bpoll_counts (poll_id, q, opt, n) VALUES (?,?,?,0)", [p.id, q, o]);
  }
  async close(id: string, at: string): Promise<boolean> { return (await this.db.run("UPDATE bpoll_polls SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'open'", [at, id])).changes > 0; }
  async hasAnswered(pollId: string, pseudonym: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM bpoll_done WHERE poll_id = ? AND pseudonym = ?", [pollId, pseudonym])); }
  /** True for the first answer of this pseudonym, false for every later or simultaneous one. */
  async markAnswered(pollId: string, pseudonym: string): Promise<boolean> {
    try { await this.db.run("INSERT INTO bpoll_done (poll_id, pseudonym) VALUES (?,?)", [pollId, pseudonym]); return true; }
    catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  /** Add one to each chosen counter, always in (question, option) order so simultaneous answers cannot deadlock each other. */
  async count(pollId: string, picked: number[][]): Promise<void> {
    for (let q = 0; q < picked.length; q++) for (const o of [...picked[q]].sort((a, b) => a - b)) await this.db.run("UPDATE bpoll_counts SET n = n + 1 WHERE poll_id = ? AND q = ? AND opt = ?", [pollId, q, o]);
  }
  async responses(pollId: string): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM bpoll_done WHERE poll_id = ?", [pollId]))!.c); }
  async counts(pollId: string): Promise<{ q: number; opt: number; n: number }[]> {
    return (await this.db.all<{ q: number; opt: number; n: number }>("SELECT q, opt, n FROM bpoll_counts WHERE poll_id = ?", [pollId])).map((r) => ({ q: Number(r.q), opt: Number(r.opt), n: Number(r.n) }));
  }
}

/** Accounts that could be asked (IDENTITY store: a separate handle, a separate read). */
export const registeredAccounts = async (identity: Db): Promise<number> => Number((await identity.get<{ c: number }>("SELECT COUNT(*) AS c FROM persons WHERE deleted_at IS NULL"))!.c);
