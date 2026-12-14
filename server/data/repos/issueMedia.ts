import type { Db } from "../types";

/**
 * Photo and voice-note references on the data layer (S-251): one row per upload; the bytes live in encrypted files, never in the database.
 * owner_id is a per-upload keyed pseudonym (the issues store holds no person ids). Same SQL on SQLite and MySQL.
 */
export interface MediaRow { id: string; owner_id: string; kind: "photo" | "voice"; mime: string; bytes: number; file: string; issue_id: string | null; created_at: string; retain_until: string }

export class IssueMedia {
  constructor(private db: Db) {}

  async insert(r: Omit<MediaRow, "issue_id">): Promise<void> {
    await this.db.run("INSERT INTO issue_media (id,owner_id,kind,mime,bytes,file,issue_id,created_at,retain_until) VALUES (?,?,?,?,?,?,NULL,?,?)",
      [r.id, r.owner_id, r.kind, r.mime, r.bytes, r.file, r.created_at, r.retain_until]);
  }
  async get(id: string): Promise<MediaRow | undefined> {
    const r = await this.db.get<MediaRow>("SELECT * FROM issue_media WHERE id = ?", [id]);
    return r ? { ...r, bytes: Number(r.bytes) } : undefined;
  }
  /** Ties an upload to the issue (or application) it belongs to, which keeps it for the retention period instead of the unattached purge. */
  async attach(id: string, issueId: string): Promise<void> { await this.db.run("UPDATE issue_media SET issue_id = ? WHERE id = ?", [issueId, id]); }
  /** Ties an upload that is still unattached; false when something else took it first, so one upload is never shared by two reports. */
  async attachIfFree(id: string, issueId: string): Promise<boolean> { return Number((await this.db.run("UPDATE issue_media SET issue_id = ? WHERE id = ? AND issue_id IS NULL", [issueId, id])).changes) === 1; }
  /** Rows marked with `marker` (a profile photo), newest first. */
  markedBy(marker: string): Promise<{ id: string; file: string }[]> { return this.db.all<{ id: string; file: string }>("SELECT id, file FROM issue_media WHERE issue_id = ? ORDER BY created_at DESC, id DESC", [marker]); }
  async keepAs(id: string, marker: string, retainUntil: string): Promise<void> { await this.db.run("UPDATE issue_media SET issue_id = ?, retain_until = ? WHERE id = ?", [marker, retainUntil, id]); }
  /** Files past their retention date, and unattached uploads created before `unattachedBefore` (ISO). */
  async expired(nowIso: string, unattachedBefore: string): Promise<{ id: string; file: string }[]> {
    return this.db.all<{ id: string; file: string }>("SELECT id, file FROM issue_media WHERE retain_until <= ? OR (issue_id IS NULL AND created_at < ?)", [nowIso, unattachedBefore]);
  }
  async byOwners(owners: string[]): Promise<{ id: string; file: string }[]> {
    const out: { id: string; file: string }[] = [];
    for (let i = 0; i < owners.length; i += 500) {
      const c = owners.slice(i, i + 500);
      out.push(...await this.db.all<{ id: string; file: string }>(`SELECT id, file FROM issue_media WHERE owner_id IN (${c.map(() => "?").join(",")})`, c));
    }
    return out;
  }
  /** Uploads attached to an issue that no longer exists. An id with ":" is a marker (profile photo, officer application), not an issue. */
  missingIssue(limit: number): Promise<{ id: string; file: string }[]> {
    return this.db.all<{ id: string; file: string }>(`SELECT id, file FROM issue_media WHERE issue_id IS NOT NULL AND issue_id NOT LIKE '%:%' AND NOT EXISTS (SELECT 1 FROM issue i WHERE i.id = issue_media.issue_id) ORDER BY id LIMIT ${Math.floor(limit)}`);
  }
  ofIssue(issueId: string): Promise<{ id: string; file: string }[]> { return this.db.all<{ id: string; file: string }>("SELECT id, file FROM issue_media WHERE issue_id = ?", [issueId]); }
  async anyIssue(): Promise<boolean> { return !!(await this.db.get("SELECT id FROM issue LIMIT 1")); }
  async delete(id: string): Promise<void> { await this.db.run("DELETE FROM issue_media WHERE id = ?", [id]); }
}
