import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { SurveyResponseCounts } from "../../server/data/repos/surveyResponseCounts";
import { createSurveyAdminRouter } from "../../server/civic/surveys/adminResponses";
import { surveyDb } from "../../server/civic/core/asyncBridge";

/** Admin-only survey response counts (@E2E-280): counts by channel, never answers or breakdowns, closed to everyone but the admin. */
let server: Server; let base = ""; let who: string | null = "admin-1";
beforeAll(async () => {
  const app = express();
  // stand-in for requireRole("admin"): no person means 401, anyone but admin-1 means 403
  app.use("/survey-admin", createSurveyAdminRouter((req, res, next) => {
    if (!who) { res.status(401).json({ error: "sign in" }); return; }
    if (who !== "admin-1") { res.status(403).json({ error: "forbidden" }); return; }
    (req as unknown as { person: { id: string } }).person = { id: who }; next();
  }));
  server = app.listen(0); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/survey-admin`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); who = "admin-1"; });

const T = "2026-12-01T00:00:00.000Z";
async function survey(id: string, status: string, title: string, opens = "2026-12-01T00:00:00.000Z") {
  await surveyDb().run(`INSERT INTO surveys (id, creator_pseudonym, creator_org_kind, topic_class, title_en, status, scope_state, opens_at, closes_at, wording_hash, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, "p-" + id, "media", "issue_service", title, status, "AP", opens, "2026-12-08T00:00:00.000Z", "h", T]);
}
const app = async (id: string, n: number) => { for (let i = 0; i < n; i++) await surveyDb().run("INSERT INTO survey_response (id, survey_id, answers, age_band, gender, tier, quality, mandal) VALUES (?,?,?,?,?,?,?,?)", [`${id}-a${i}`, id, '{"q":"SECRET-ANSWER"}', "25-34", "f", "T1", "ok", "KOLLURU-MANDAL"]); };
const asst = async (id: string, n: number) => { for (let i = 0; i < n; i++) await surveyDb().run("INSERT INTO survey_response_assisted (id, survey_id, answers, age_band, gender, tier, quality, mandal, channel, platform_linkable) VALUES (?,?,?,?,?,?,?,?,'assisted',1)", [`${id}-s${i}`, id, '{"q":"SECRET-ANSWER"}', "25-34", "f", "T1", "ok", "KOLLURU-MANDAL"]); };
const get = async () => { const r = await fetch(base + "/responses"); return { status: r.status, text: await r.text() }; };

describe("admin survey response counts", () => {
  it("is closed to people without the admin role", async () => {
    who = null; expect((await get()).status).toBe(401);
    who = "panel-1"; expect((await get()).status).toBe(403);
  });

  it("counts responses by channel for each registered survey and leaves drafts out", async () => {
    await survey("s1", "open", "Water"); await survey("s2", "closed", "Roads", "2026-11-01T00:00:00.000Z"); await survey("s3", "draft", "Private draft");
    await app("s1", 3); await asst("s1", 2); await app("s2", 1);
    const rows = await new SurveyResponseCounts(surveyDb()).list();
    expect(rows.map((r) => r.id)).toEqual(["s1", "s2"]);
    expect(rows[0].responses).toEqual({ app: 3, assisted: 2, total: 5 });
    expect(rows[1].responses).toEqual({ app: 1, assisted: 0, total: 1 });
  });

  it("shows zero for a survey nobody has answered, and an empty list when none is registered", async () => {
    expect(JSON.parse((await get()).text).surveys).toEqual([]);
    await survey("s1", "open", "Water");
    expect(JSON.parse((await get()).text).surveys[0].responses).toEqual({ app: 0, assisted: 0, total: 0 });
  });

  it("never returns an answer, an age band, a gender, a mandal or a token, and is not cacheable", async () => {
    await survey("s1", "open", "Water"); await app("s1", 2); await asst("s1", 1);
    const r = await fetch(base + "/responses"); const text = await r.text();
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(text).not.toMatch(/SECRET-ANSWER|KOLLURU|25-34|"gender"|"age_band"|"mandal"|token/i);
    expect(JSON.parse(text).surveys[0].responses.total).toBe(3);
  });
});
