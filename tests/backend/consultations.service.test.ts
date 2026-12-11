import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getStore } from "../../server/civic/core";
import { runConsultationJobs, setCommentReviewer, submitFeedback } from "../../server/civic/consultations";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { DAY, admin, call, callRaw, citizen, clock, draft, endWorld, freshWorld, officer, openConsultation, person, startServer, stopServer, tick } from "../civic/consultations/helpers";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/**
 * Consultations on the data layer (S-252), through the real router with the survey store on SQLite and on MySQL 8.4: the whole lifecycle,
 * and the races that read-then-write code could lose (one feedback row per person, a panel decision, the close job, the closing report).
 */
const fb = (clause: number, stance: string, extra: Record<string, unknown> = {}) => ({ clause, stance, ...extra });
const auditActions = () => (getStore("audit").prepare("SELECT action FROM audit_log WHERE action LIKE 'consultation.%' OR action = 'read.sensitive'").all() as { action: string }[]).map((r) => r.action);

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`consultations on ${label}`, { timeout: 180_000 }, () => {
    let h: Handle, audio = "";
    const rows = (sql: string, params: string[] = []) => h.db.all<Record<string, unknown>>(sql, params);
    beforeAll(startServer);
    afterAll(stopServer);
    beforeEach(async () => {
      await freshWorld();
      audio = fs.mkdtempSync(path.join(os.tmpdir(), "consult-audio-"));
      process.env.CONSULT_AUDIO_DIR = audio;
      h = await make();
      setSurveyDb(h.db);
    }, 120_000);
    afterEach(async () => {
      setSurveyDb(null); endWorld(); delete process.env.CONSULT_AUDIO_DIR;
      fs.rmSync(audio, { recursive: true, force: true });
      await h?.done();
    }, 120_000);

    it("@E2E-402 runs from draft to completed: correction, recording, feedback, moderation, figures and closing report", async () => {
      process.env.SURVEY_MIN_CELL = "5"; process.env.SURVEY_ROUND_TO = "5"; process.env.SURVEY_PUBLISH_DELAY_HOURS = "24";
      const base = draft();
      const clauses = [{ ...base.clauses[0], audio: [{ group: "farmers", file_id: "yard.ogg", duration_s: 40, status: "recorded" }] }, base.clauses[1]];
      const { id, creator } = await openConsultation({ clauses });
      expect(getStore("survey").prepare("SELECT COUNT(*) c FROM consultations").get()).toMatchObject({ c: 0 }); // every write went to the given store

      expect((await call(null, "GET", "?q=marketing&department=agriculture&state=ap")).body.consultations.map((c: any) => c.id)).toEqual([id]);
      expect((await call(creator, "GET", "/mine")).body.consultations[0]).toMatchObject({ id, status: "open" });

      const bytes = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(64, 7)]);
      const upload = await callRaw(creator, "POST", `/${id}/audio/upload?clause=1&group=farmers`, bytes, { "content-type": "audio/ogg" });
      expect(upload.status).toBe(201);
      expect((await callRaw(null, "GET", `/${id}/clauses/1/audio/farmers`)).status).toBe(409);
      expect((await call(await admin(), "POST", `/${id}/audio/review`, { clause: 1, group: "farmers" })).status).toBe(200);
      expect((await call(await admin(), "POST", `/${id}/audio/review`, { clause: 1, group: "farmers" })).status).toBe(200); // once is enough
      expect((await callRaw(null, "GET", `/${id}/clauses/1/audio/farmers`)).bytes).toEqual(bytes);
      expect((await call(null, "GET", `/${id}/clauses/1`)).body.clause.audio[0].status).toBe("reviewed");
      expect((await callRaw(creator, "POST", `/${id}/audio/upload?clause=1&group=farmers`, bytes, { "content-type": "audio/ogg" })).status).toBe(409);

      const correction = await call(creator, "POST", `/${id}/corrections`, { reason_en: "The summary of the payment period was unclear.", clauses: [{ n: 2, summary_en: "Traders must pay farmers within five days of a sale." }] });
      expect(correction.status, JSON.stringify(correction.body)).toBe(201);
      expect((await call(await admin(), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok", correction_id: correction.body.id })).body.result).toBe("correction_pending");
      expect((await call(await admin(), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok", correction_id: correction.body.id })).body.result).toBe("correction_applied");
      const staff = (await call(creator, "GET", `/${id}/corrections`)).body;
      expect(staff.corrections[0]).toMatchObject({ status: "applied", approvals: 2, rejections: 0 });
      expect(staff.corrections[0].diff.map((d: any) => d.field)).toEqual(["summary_en"]);
      expect((await call(null, "GET", `/${id}`)).body.versions.map((v: any) => v.version)).toEqual([1, 2]);
      expect((await call(null, "GET", `/${id}/versions/2`)).body.content_hash).toBe(correction.body.content_hash);

      const people = await Promise.all(Array.from({ length: 10 }, () => citizen()));
      for (const [i, p] of people.entries()) {
        const extra = i === 0 ? { comment: "Please keep the yard fee low for small farmers.", public_ok: true } : i === 1 ? { comment: "call me on 9876543210 about this", public_ok: true } : {};
        expect((await call(p, "POST", `/${id}/feedback`, fb(1, "support", extra))).status).toBe(201);
      }
      expect((await call(people[0], "GET", `/${id}/mine`)).body.feedback).toHaveLength(1);
      const mod = await person({ role: "moderator" });
      const held = (await call(mod, "GET", `/${id}/comments/held`)).body.comments;
      expect(held).toHaveLength(1);
      expect((await call(mod, "POST", `/${id}/comments/${held[0].feedback_id}/moderate`, { decision: "reject" })).status).toBe(200);
      expect((await call(mod, "GET", `/${id}/comments/held?status=rejected`)).body.comments).toHaveLength(1);

      tick(21 * DAY);
      expect(await runConsultationJobs(clock.now)).toMatchObject({ closed: 1, expired: 0 });
      tick(25 * 3_600_000);
      expect((await call(people[2], "POST", `/${id}/feedback`, fb(1, "oppose"))).body.code).toBe("consultation_closed");
      const figures = (await call(null, "GET", `/${id}/figures`)).body;
      expect(figures.participation.participants).toBe(10);
      expect(figures.clauses[0].participants).toBe(10);
      expect((await call(null, "GET", `/${id}/comments`)).body.comments.map((c: any) => c.clause)).toEqual([1]);

      const officerOfDept = creator;
      const analyst = (await call(officerOfDept, "GET", `/${id}/analyst`)).body;
      expect(analyst.coverage.comments_total).toBe(2);
      const ids = (await rows("SELECT id FROM consultation_feedback WHERE comment IS NOT NULL")).map((r) => String(r.id));
      expect((await call(officerOfDept, "POST", `/${id}/review/comments`, { feedback_ids: [...ids, "nope"] })).body.recorded).toBe(2);
      expect((await call(officerOfDept, "POST", `/${id}/review/comments`, { feedback_ids: ids })).body.recorded).toBe(0);
      setCommentReviewer({ name: "tool", kind: "machine", review: (items) => ({ summarised_ids: items.map((i) => i.id), themes: [{ clause: 1, label_en: "Yard fee" }] }) });
      expect((await call(officerOfDept, "POST", `/${id}/review/run`)).body).toMatchObject({ summarised: 1, themes: 1 });
      expect((await call(officerOfDept, "POST", `/${id}/themes`, { label_en: "Payment period" })).status).toBe(201);
      expect((await call(await admin(), "POST", `/${id}/closing-report/publish`)).body.code).toBe("closing_report_incomplete");
      expect((await call(officerOfDept, "POST", `/${id}/complete`)).body.code).toBe("closing_report_required");
      for (const clause of [1, 2]) {
        expect((await call(officerOfDept, "POST", `/${id}/closing-report/responses`, { clause, kind: "response", text_en: "The department will review the fee schedule before the bill is introduced." })).status).toBe(200);
      }
      expect((await call(officerOfDept, "GET", `/${id}/closing-report/preview`)).body.missing).toEqual([]);
      const published = await call(await admin(), "POST", `/${id}/closing-report/publish`);
      expect(published.status, JSON.stringify(published.body)).toBe(200);
      const report = (await call(null, "GET", `/${id}/closing-report`)).body;
      expect(report.snapshot_hash).toBe(published.body.snapshot_hash);
      expect(report.report.review_coverage).toMatchObject({ reviewed_by_human: 2, machine_summarised: 1 });
      expect((await call(officerOfDept, "POST", `/${id}/themes`, { label_en: "Too late" })).body.code).toBe("report_published");
      expect((await call(officerOfDept, "POST", `/${id}/complete`)).status).toBe(200);
      expect((await call(null, "GET", `/${id}`)).body).toMatchObject({ status: "completed", closing_report: { status: "published" } });
      expect((await call(null, "GET", `/${id}/log`)).body.entries.map((e: any) => e.kind)).toContain("report_published");
      for (const action of ["consultation.create", "consultation.submit", "consultation.panel.review", "consultation.approve", "consultation.publish", "consultation.audio.upload", "consultation.audio.review",
        "consultation.correction", "read.sensitive", "consultation.comment.moderate", "consultation.close", "consultation.analyst.read", "consultation.review.comments", "consultation.review.run",
        "consultation.report.response", "consultation.report.publish", "consultation.complete"]) expect(auditActions(), action).toContain(action);
    });

    it("@E2E-403 keeps one feedback row per person and clause when the writes arrive together", async () => {
      const { id } = await openConsultation();
      const one = await citizen();
      const stances = ["support", "oppose", "unclear", "support_changes", "prefer_not", "support", "oppose", "unclear"];
      const mine = await Promise.all(stances.map((s) => submitFeedback(one.id, id, fb(1, s), "198.51.100.7", clock.now)));
      expect(mine.every((r) => r.ok)).toBe(true);
      expect(mine.filter((r) => r.ok && !r.edited)).toHaveLength(1);
      const stored = await rows("SELECT edits FROM consultation_feedback WHERE consultation_id = ?", [id]);
      expect(stored).toEqual([{ edits: 7 }]);

      const two = await citizen();
      const http = await Promise.all(stances.map((s) => call(two, "POST", `/${id}/feedback`, fb(2, s))));
      expect(http.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
      const crowd = await Promise.all(Array.from({ length: 12 }, () => citizen()));
      await Promise.all(crowd.map((p) => submitFeedback(p.id, id, fb(1, "support"), "203.0.113.5", clock.now)));
      expect((await rows("SELECT id FROM consultation_feedback WHERE clause_n = 1")).length).toBe(13);
      expect((await rows("SELECT id FROM consultation_feedback WHERE clause_n = 2")).length).toBe(1);
      expect((await h.db.get<{ s: number }>("SELECT SUM(n) AS s FROM consultation_burst"))!.s).toBe(28); // every accepted write was counted
    });

    it("@E2E-404 decides once: panel approvals, draft edits, the close job and the closing report", async () => {
      const creator = await officer();
      const id = (await call(creator, "POST", "", draft())).body.id as string;
      const edits = await Promise.all(["A first changed title", "A second changed title"].map((title_en) => call(creator, "PATCH", `/${id}`, { title_en })));
      expect(edits.map((r) => r.body.version).sort()).toEqual([2, 3]);
      expect((await call(creator, "POST", `/${id}/submit`)).status).toBe(200);
      const same = await admin();
      const twice = await Promise.all([1, 2].map(() => call(same, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })));
      expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
      const last = await Promise.all([await admin(), await admin()].map((p) => call(p, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })));
      expect(last.map((r) => r.status).sort()).toEqual([200, 409]); // the second approval approves; the third finds it approved
      expect((await rows("SELECT seq FROM consultation_log WHERE kind = 'approved'")).length).toBe(1);
      expect((await call(creator, "POST", `/${id}/publish`)).status).toBe(200);

      tick(21 * DAY);
      const closing = await Promise.all([runConsultationJobs(clock.now), runConsultationJobs(clock.now)]);
      expect(closing[0].closed + closing[1].closed).toBe(1);
      expect((await rows("SELECT seq FROM consultation_log WHERE kind = 'closed'")).length).toBe(1);
      tick(60 * DAY);
      const flagging = await Promise.all([runConsultationJobs(clock.now), runConsultationJobs(clock.now)]);
      expect(flagging[0].overdue_flagged + flagging[1].overdue_flagged).toBe(1);

      for (const clause of [1, 2]) await call(creator, "POST", `/${id}/closing-report/responses`, { clause, kind: "no_change", text_en: "No change: the provision is needed to protect small farmers." });
      const publishing = await Promise.all([await admin(), await admin()].map((p) => call(p, "POST", `/${id}/closing-report/publish`)));
      expect(publishing.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(auditActions().filter((a) => a === "consultation.report.publish")).toHaveLength(1);
      expect(auditActions().filter((a) => a === "consultation.approve")).toHaveLength(1);
    });
  });
}

suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
