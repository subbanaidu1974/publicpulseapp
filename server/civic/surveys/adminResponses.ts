/**
 * Admin-only survey response counts, mounted at /api/v1/civic/survey-admin (server/civic/index.ts).
 *
 *  GET /responses   one row per survey that has left draft: status, window, creator organisation kind, and how many responses came in by
 *                   channel (app or web, and assisted by phone or volunteer).
 *
 * What it does not do, by design: it never returns an answer, an option tally, an age band, a gender, a mandal or any token. The published
 * figures rule (no live counts of answers; small groups suppressed; figures only after close plus a delay) is about answers, and this screen
 * does not touch it. A total response count is an operating figure for the administrator (is the survey reaching people, is it near its cap).
 * Every view is written to the audit log. Only the admin role passes the gate; a survey panel member or the creator does not.
 * The query lives in server/data/repos/surveyResponseCounts.ts (async data layer); the tables come from registry.ts and responses.ts.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { auditAsync, requireRole } from "../core";
import { surveyDb } from "../core/asyncBridge";
import { SurveyResponseCounts } from "../../data/repos/surveyResponseCounts";
import "./registry"; // registers the surveys table this reads
import "./responses"; // registers the survey_response tables this reads

export function createSurveyAdminRouter(gate: (req: Request, res: Response, next: NextFunction) => void = requireRole("admin")): Router {
  const r = Router();
  r.use(gate);
  r.get("/responses", async (req, res, next) => {
    try {
      const surveys = await new SurveyResponseCounts(surveyDb()).list();
      await auditAsync(req.person!.id, "survey.admin.responses.view", "survey:*", { surveys: surveys.length });
      res.setHeader("Cache-Control", "no-store");
      res.json({ surveys, note: "Counts only. Answers and breakdowns are published as figures after a survey closes." });
    } catch (e) { next(e); }
  });
  return r;
}
export const surveyAdminRouter = createSurveyAdminRouter();
