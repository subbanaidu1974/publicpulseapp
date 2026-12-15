import type { Db } from "../types";

/**
 * Lexicon change proposals on the data layer (S-251): a proposal is reviewed by other moderators before it is applied to the lexicon file.
 * proposer_id, rejected_by and the approvals list hold actor pseudonyms, never person ids. Same SQL on SQLite and MySQL.
 */
export interface ChangeRow {
  id: string; op: "add" | "retire"; list: string; term: string; status: string; proposer_id: string; approvals: string; rejected_by: string | null;
  note: string | null; created_at: string; decided_at: string | null; applied_version: number | null;
}

export class LexiconChanges {
  constructor(private db: Db) {}

  private fix(r: ChangeRow): ChangeRow { return { ...r, applied_version: r.applied_version === null ? null : Number(r.applied_version) }; }

  /** Newest first, at most 200, optionally one status. */
  async list(status?: string): Promise<ChangeRow[]> {
    const rows = status
      ? await this.db.all<ChangeRow>("SELECT * FROM lexicon_change WHERE status = ? ORDER BY created_at DESC LIMIT 200", [status])
      : await this.db.all<ChangeRow>("SELECT * FROM lexicon_change ORDER BY created_at DESC LIMIT 200");
    return rows.map((r) => this.fix(r));
  }
  /** One page (S-277), newest first; `after` is the [created_at, id] of the last row of the page before. Ask for limit + 1 to know whether there is more. */
  async listAfter(status: string | undefined, after: [string, string] | null, n: number): Promise<ChangeRow[]> {
    const lim = Math.max(1, Math.min(1000, Math.floor(n)));
    const where = [...(status ? ["status = ?"] : []), ...(after ? ["(created_at < ? OR (created_at = ? AND id < ?))"] : [])];
    const params = [...(status ? [status] : []), ...(after ? [after[0], after[0], after[1]] : [])];
    return (await this.db.all<ChangeRow>(`SELECT * FROM lexicon_change${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, id DESC LIMIT ${lim}`, params)).map((r) => this.fix(r));
  }
  /** Pending proposals for one operation and list (the caller compares the normalised term, which SQL cannot do the same on both engines). */
  async pending(op: string, list: string): Promise<ChangeRow[]> {
    return (await this.db.all<ChangeRow>("SELECT * FROM lexicon_change WHERE status = 'pending' AND op = ? AND list = ?", [op, list])).map((r) => this.fix(r));
  }
  /** Terms of the proposals already decided (applied or rejected) for one operation and list. */
  async closedTerms(op: string, list: string): Promise<string[]> {
    return (await this.db.all<{ term: string }>("SELECT term FROM lexicon_change WHERE status <> 'pending' AND op = ? AND list = ?", [op, list])).map((r) => r.term);
  }
  /** One proposal; inside a transaction `lock` holds the row so two reviewers cannot both read the same approvals. */
  async get(id: string, lock = false): Promise<ChangeRow | undefined> {
    const sql = "SELECT * FROM lexicon_change WHERE id = ?";
    const r = await this.db.get<ChangeRow>(lock ? this.db.forUpdate(sql) : sql, [id]);
    return r ? this.fix(r) : undefined;
  }
  async insert(r: { id: string; op: string; list: string; term: string; proposer_id: string; note: string | null; created_at: string }): Promise<void> {
    await this.db.run("INSERT INTO lexicon_change (id,op,list,term,status,proposer_id,approvals,note,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      [r.id, r.op, r.list, r.term, "pending", r.proposer_id, "[]", r.note, r.created_at]);
  }
  async reject(id: string, by: string, at: string): Promise<void> { await this.db.run("UPDATE lexicon_change SET status = 'rejected', rejected_by = ?, decided_at = ? WHERE id = ?", [by, at, id]); }
  async setApprovals(id: string, approvals: string[]): Promise<void> { await this.db.run("UPDATE lexicon_change SET approvals = ? WHERE id = ?", [JSON.stringify(approvals), id]); }
  async markApplied(id: string, approvals: string[], at: string, version: number): Promise<void> {
    await this.db.run("UPDATE lexicon_change SET approvals = ?, status = 'applied', decided_at = ?, applied_version = ? WHERE id = ?", [JSON.stringify(approvals), at, version, id]);
  }
}
