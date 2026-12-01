import type { Db } from "../types";

/**
 * How many responses each registered survey has received, by channel. Counts only: this query never selects an answer, an age band, a gender,
 * a mandal or a token, so no caller can leak one through it. Drafts are private and left out. Same SQL on SQLite and MySQL 8.4.
 */
export interface ResponseCountRow {
  id: string; title_en: string; status: string; topic_class: string; scope_state: string; creator_org_kind: string;
  opens_at: string; closes_at: string; opened_at: string | null; closed_at: string | null;
  responses: { app: number; assisted: number; total: number };
}

export class SurveyResponseCounts {
  constructor(private db: Db) {}
  async list(limit = 500): Promise<ResponseCountRow[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT s.id, s.title_en, s.status, s.topic_class, s.scope_state, s.creator_org_kind, s.opens_at, s.closes_at, s.opened_at, s.closed_at,
         (SELECT COUNT(*) FROM survey_response r WHERE r.survey_id = s.id) AS app,
         (SELECT COUNT(*) FROM survey_response_assisted a WHERE a.survey_id = s.id) AS assisted
       FROM surveys s WHERE s.status <> 'draft' ORDER BY s.opens_at DESC, s.id LIMIT ?`, [limit]);
    return rows.map((r) => {
      const app = Number(r.app ?? 0), assisted = Number(r.assisted ?? 0);
      return {
        id: String(r.id), title_en: String(r.title_en), status: String(r.status), topic_class: String(r.topic_class), scope_state: String(r.scope_state),
        creator_org_kind: String(r.creator_org_kind), opens_at: String(r.opens_at), closes_at: String(r.closes_at),
        opened_at: (r.opened_at as string | null) ?? null, closed_at: (r.closed_at as string | null) ?? null,
        responses: { app, assisted, total: app + assisted },
      };
    });
  }
}
