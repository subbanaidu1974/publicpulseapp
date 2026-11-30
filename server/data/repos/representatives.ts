import type { Db } from "../types";

/**
 * Representative replies and grievance links on the data layer (S-251, first module of the issues store). Same SQL on SQLite and MySQL.
 * The author is only a keyed actor pseudonym; a reply is a thread of immutable versions (a revision appends a row, nothing is edited in place).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export type ReplyStatus = "visible" | "held" | "removed";
export interface ReplyRow {
  id: string; issue_id: string; version: number; author_id: string | null; constituency: string; body: string; scheme_tags: string; status: ReplyStatus;
  hold_reasons: string; note: string | null; decided_by: string | null; decided_at: string | null; created_at: string;
}
export interface NewReply { id: string; issue_id: string; version: number; author_id: string; constituency: string; body: string; scheme_tags: string; status: ReplyStatus; hold_reasons: string; at: string }
export interface LinkRow { id: string; issue_id: string; system: string; reference: string; status: string; requested_by: string | null; created_at: string; updated_at: string }
export interface PublicIssue { id: string; village_lgd: string; category: string; department: string; desc_en: string | null; desc_te: string | null }

const fixReply = (r: Row): ReplyRow => ({ ...(r as ReplyRow), version: Number(r.version) });

export class RepresentativesStore {
  constructor(private db: Db) {}

  /** An issue as the public sees it (moderation ok), or undefined. */
  publicIssue(id: string): Promise<PublicIssue | undefined> {
    return this.db.get<PublicIssue>("SELECT id, village_lgd, category, department, desc_en, desc_te FROM issue WHERE id = ? AND moderation = 'ok'", [id]);
  }

  /** Every version of an issue's reply, oldest first. */
  async replies(issueId: string): Promise<ReplyRow[]> { return (await this.db.all<Row>("SELECT * FROM rep_reply WHERE issue_id = ? ORDER BY version", [issueId])).map(fixReply); }
  async reply(id: string): Promise<ReplyRow | undefined> { const r = await this.db.get<Row>("SELECT * FROM rep_reply WHERE id = ?", [id]); return r ? fixReply(r) : undefined; }
  /** Appends a version. A second row for the same issue and version is refused (kind "unique"), so two simultaneous revisions cannot both win. */
  async insertReply(r: NewReply): Promise<void> {
    await this.db.run("INSERT INTO rep_reply (id, issue_id, version, author_id, constituency, body, scheme_tags, status, hold_reasons, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [r.id, r.issue_id, r.version, r.author_id, r.constituency, r.body, r.scheme_tags, r.status, r.hold_reasons, r.at]);
  }
  /** Held versions waiting for a moderator, oldest first. */
  async held(limit = 200): Promise<ReplyRow[]> { return (await this.db.all<Row>("SELECT * FROM rep_reply WHERE status = 'held' ORDER BY created_at LIMIT " + Math.max(1, Math.floor(limit)))).map(fixReply); }
  /** A moderator's decision. */
  async decide(id: string, status: ReplyStatus, note: string | null, decidedBy: string, atIso: string): Promise<void> {
    await this.db.run("UPDATE rep_reply SET status = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?", [status, note, decidedBy, atIso, id]);
  }

  async link(issueId: string, system: string): Promise<LinkRow | undefined> { return this.db.get<LinkRow>("SELECT * FROM grievance_link WHERE issue_id = ? AND `system` = ?", [issueId, system]); }
  /** Records the forward once per issue and system; a repeat is ignored (returns false). */
  async insertLink(l: { id: string; issue_id: string; system: string; reference: string; status: string; requested_by: string; at: string }): Promise<boolean> {
    try {
      await this.db.run("INSERT INTO grievance_link (id, issue_id, `system`, reference, status, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", [l.id, l.issue_id, l.system, l.reference, l.status, l.requested_by, l.at, l.at]);
      return true;
    } catch (e) { if ((e as { kind?: string }).kind === "unique") return false; throw e; }
  }
  async setLinkStatus(id: string, status: string, atIso: string): Promise<void> { await this.db.run("UPDATE grievance_link SET status = ?, updated_at = ? WHERE id = ?", [status, atIso, id]); }
}
