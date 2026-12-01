import { call } from "./civic";

/** Client for the admin-only survey response counts (GET /api/v1/civic/survey-admin/responses, server/civic/surveys/adminResponses.ts). Counts only. */
export interface SurveyResponseRow {
  id: string; title_en: string; status: string; topic_class: string; scope_state: string; creator_org_kind: string;
  opens_at: string; closes_at: string; opened_at: string | null; closed_at: string | null;
  responses: { app: number; assisted: number; total: number };
}
export const surveyAdminApi = {
  responses: () => call<{ surveys: SurveyResponseRow[]; note: string }>("/survey-admin/responses", { fresh: true }),
};
