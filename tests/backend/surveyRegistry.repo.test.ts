import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionAsync, getDb, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import type { RoleName } from "../../server/civic/core";
import { setSurveyDb } from "../../server/civic/surveys/db";
import { closeDueSurveysAsync, registryRouter } from "../../server/civic/surveys/registry";
import { buildPublishedSnapshot, getStoredFigures, publishDueSurveys, setFigureSource } from "../../server/civic/surveys/results";
import { setRegistryClock } from "../../server/civic/surveys/types";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/**
 * The survey registry on the data layer (S-252): the whole lifecycle through the real router with the survey store on SQLite and on MySQL,
 * and the races the old read-then-write code could lose: the last quota place, two panel decisions at once, cancel against close, an edit
 * against a submit, and two servers running the close job or the publishing job at the same moment.
 */
const DAY = 86_400_000;
const NOW = new Date("2026-12-01T10:00:00Z");
interface P { id: string; token: string }

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`survey registry on ${label} @E2E-346`, { timeout: 180_000 }, () => {
    let h: Handle, server: Server, base = "";
    beforeAll(async () => {
      const app = express();
      app.use("/surveys", registryRouter);
      await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/surveys`;
    });
    afterAll(() => { server.close(); });
    beforeEach(async () => { resetDbForTests(); migrate(); setRegistryClock(() => NOW); setFigureSource(null); h = await make(); setSurveyDb(h.db); });
    afterEach(async () => { setSurveyDb(null); setRegistryClock(null); setFigureSource(null); await h.done(); });

    const person = async (role?: RoleName, dept?: string): Promise<P> => {
      const id = randomUUID(), now = new Date().toISOString();
      getDb().prepare("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)").run(id, now, now);
      if (role) await grantRoleAsync("system", id, role, null, dept ?? null);
      return { id, token: await createSessionAsync(id) };
    };
    const call = async (p: P | null, method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(p ? { authorization: "Bearer " + p.token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const t = await r.text();
      return { status: r.status, body: (t ? JSON.parse(t) : {}) as Record<string, any> };
    };
    const opt = (en: string, prefer_not = false) => ({ label_en: en, label_te: "ఎంపిక " + en, prefer_not });
    const issue = (title = "Drinking water supply in your village") => ({
      topic_class: "issue_service", title_en: title, title_te: "మీ గ్రామంలో తాగునీటి సరఫరా", scope: { state: "AP", units: {} },
      opens_at: NOW.toISOString(), closes_at: new Date(NOW.getTime() + 7 * DAY).toISOString(),
      questions: [{ kind: "single", text_en: "How reliable is the drinking water supply in your village?", text_te: "మీ గ్రామంలో తాగునీటి సరఫరా ఎంత నమ్మదగినది?", options: [opt("Reliable"), opt("Unreliable")] }],
    });
    const political = (n: number) => ({
      topic_class: "political", title_en: `Opinion on the new road policy ${n}`, title_te: "కొత్త రహదారి విధానంపై అభిప్రాయం", scope: { state: "AP", units: {} },
      opens_at: NOW.toISOString(), closes_at: new Date(NOW.getTime() + 7 * DAY).toISOString(),
      questions: [{ kind: "single", text_en: "How satisfied are you with the new road policy?", text_te: "కొత్త రహదారి విధానంతో మీరు ఎంత సంతృప్తిగా ఉన్నారు?", options: [opt("Satisfied"), opt("Not satisfied"), opt("Prefer not to say", true)] }],
    });
    const create = async (p: P, d: Record<string, unknown> = issue()) => { const r = await call(p, "POST", "", d); expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body.id as string; };
    const toReview = async (p: P, d?: Record<string, unknown>) => { const id = await create(p, d); const s = await call(p, "POST", `/${id}/submit`); expect(s.status, JSON.stringify(s.body)).toBe(200); return id; };

    it("create, submit, two approvals, open and close; the public record, the versions and the log agree", async () => {
      const tdp = await person("politician", "TDP");
      const id = await create(tdp);
      expect((await call(null, "GET", `/${id}`)).status).toBe(404); // a draft is private
      expect((await call(tdp, "GET", "/mine")).body.surveys[0].id).toBe(id);
      expect((await call(tdp, "POST", `/${id}/submit`)).status).toBe(200);
      expect((await call(null, "GET", `/${id}`)).body.status).toBe("in_review");
      expect((await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })).body.status).toBe("in_review");
      expect((await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })).body.status).toBe("approved");
      expect((await call(tdp, "POST", `/${id}/open`)).status).toBe(200);
      const pub = (await call(null, "GET", `/${id}`)).body;
      expect(pub.status).toBe("open");
      expect(pub.questions[0].options).toHaveLength(2);
      expect(pub.versions).toHaveLength(1);
      expect(pub.panel.approvals).toBe(2);
      expect((await call(null, "GET", `/${id}/versions/1`)).body.wording_hash).toBe(pub.wording_hash);
      expect((await call(null, "GET", "")).body.surveys.map((s: { id: string }) => s.id)).toEqual([id]);
      expect((await call(tdp, "POST", `/${id}/close`)).status).toBe(200);
      await expect(h.db.run("UPDATE surveys SET status = 'open' WHERE id = ?", [id])).rejects.toThrow(/status_cannot_go_back/);
      const log = (await call(null, "GET", "/registry/log")).body.entries as { seq: number; kind: string }[];
      expect(log.map((e) => e.kind)).toEqual(["registered", "panel_decision", "panel_decision", "approved", "opened", "closed"]);
      expect(log.map((e) => e.seq)).toEqual([...log.map((e) => e.seq)].sort((a, b) => a - b));
    });

    it("the creator's draft can be edited until it is submitted, and a frozen wording cannot be changed behind the API", async () => {
      const tdp = await person("politician", "TDP");
      const id = await create(tdp);
      expect((await call(tdp, "PATCH", `/${id}`, { title_en: "A changed water supply title" })).body.version).toBe(2);
      await call(tdp, "POST", `/${id}/submit`);
      expect((await call(tdp, "PATCH", `/${id}`, { title_en: "Too late to change this" })).status).toBe(409);
      await expect(h.db.run("UPDATE surveys SET title_en = 'sneaky' WHERE id = ?", [id])).rejects.toThrow(/wording_frozen/);
      await expect(h.db.run("DELETE FROM survey_options")).rejects.toThrow(/wording_frozen/);
      await expect(h.db.run("UPDATE survey_registry_log SET kind = 'x'")).rejects.toThrow(/registry_append_only/);
      await expect(h.db.run("DELETE FROM survey_versions")).rejects.toThrow(/registry_append_only/);
    });

    it("the last quota place goes to one submit: four submits of one organisation at once, two places", async () => {
      const people = await Promise.all(Array.from({ length: 4 }, () => person("politician", "TDP"))); // one party code: one shared quota (political: 2 in 30 days)
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push(await create(people[i], political(i)));
      const r = await Promise.all(ids.map((id, i) => call(people[i], "POST", `/${id}/submit`)));
      expect(r.map((x) => x.status).sort()).toEqual([200, 200, 429, 429]);
      expect(r.filter((x) => x.status === 429).every((x) => x.body.code === "quota_exceeded")).toBe(true);
      const q = await call(people[0], "GET", "/quota?topic_class=political");
      expect(q.body).toMatchObject({ used: 2, remaining: 0, allowed: false });
      const events = await h.db.all("SELECT survey_id FROM survey_quota_events");
      expect(events).toHaveLength(2);
    });

    it("a survey sent back and submitted again is not counted twice", async () => {
      const tdp = await person("politician", "TDP");
      const id = await toReview(tdp, political(1));
      expect((await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "reject", notes: "needs a clearer question please" })).body.status).toBe("draft");
      expect((await call(tdp, "POST", `/${id}/submit`)).status).toBe(200);
      expect((await call(tdp, "GET", "/quota?topic_class=political")).body.used).toBe(1);
      expect((await h.db.all("SELECT 1 FROM survey_versions")).length).toBe(1); // the wording did not change: one registered version
    });

    it("two panel decisions at the same moment are counted once each and the approval happens once", async () => {
      const id = await toReview(await person("politician", "TDP"));
      const a = await person("admin"), b = await person("admin"), c = await person("admin");
      const r = await Promise.all([a, b, c].map((p) => call(p, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })));
      expect(r.every((x) => x.status === 200 || x.status === 409)).toBe(true);
      expect(r.filter((x) => x.status === 200).length).toBeGreaterThanOrEqual(2);
      const kinds = (await call(null, "GET", "/registry/log")).body.entries.map((e: { kind: string }) => e.kind);
      expect(kinds.filter((k: string) => k === "approved")).toHaveLength(1);
      expect((await call(null, "GET", `/${id}`)).body.status).toBe("approved");
    });

    it("one reviewer pressing approve twice at once counts once", async () => {
      const id = await toReview(await person("politician", "TDP"));
      const a = await person("admin");
      const r = await Promise.all([1, 2, 3].map(() => call(a, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })));
      expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409]);
      expect(await h.db.all("SELECT 1 FROM panel_reviews WHERE survey_id = ?", [id])).toHaveLength(1);
    });

    it("cancel and close at the same moment: one of them wins and the record shows one ending", async () => {
      const tdp = await person("politician", "TDP");
      const id = await toReview(tdp);
      await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" });
      await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" });
      await call(tdp, "POST", `/${id}/open`);
      const r = await Promise.all([
        call(tdp, "POST", `/${id}/close`),
        call(tdp, "POST", `/${id}/cancel`, { reason_code: "error_in_wording", reason_text: "The wording had an error that we found." }),
        call(tdp, "POST", `/${id}/close`),
      ]);
      const ok = r.filter((x) => x.status === 200);
      expect(ok.length).toBe(1);
      const ends = (await call(null, "GET", "/registry/log")).body.entries.filter((e: { kind: string }) => e.kind === "closed" || e.kind === "cancelled");
      expect(ends).toHaveLength(1);
      expect((await call(null, "GET", `/${id}`)).body.status).toBe(ok[0].body.status);
    });

    it("an edit racing a submit never leaves a registered version that differs from the survey", async () => {
      for (let round = 0; round < 3; round++) {
        const tdp = await person("politician", "TDP"), id = await create(tdp);
        const [patch] = await Promise.all([call(tdp, "PATCH", `/${id}`, { title_en: `A changed water supply title ${round}` }), call(tdp, "POST", `/${id}/submit`)]);
        expect([200, 409]).toContain(patch.status);
        const s = (await h.db.get<{ wording_hash: string; version: number; status: string }>("SELECT wording_hash, version, status FROM surveys WHERE id = ?", [id]))!;
        if (s.status === "in_review") {
          const v = await h.db.all<{ wording_hash: string; version: number }>("SELECT wording_hash, version FROM survey_versions WHERE survey_id = ?", [id]);
          expect(v).toHaveLength(1);
          expect(v[0].wording_hash).toBe(s.wording_hash);
          expect(Number(v[0].version)).toBe(Number(s.version));
        }
      }
    });

    it("two servers running the close job at once close each survey once and log it once", async () => {
      const tdp = await person("politician", "TDP");
      for (let i = 0; i < 3; i++) await toReview(tdp, issue(`Water supply survey number ${i}`)); // in review, window ends in 7 days
      const later = new Date(NOW.getTime() + 10 * DAY);
      const r = await Promise.all([closeDueSurveysAsync(later, h.db), closeDueSurveysAsync(later, h.db), closeDueSurveysAsync(later, h.db)]);
      expect(r.reduce((a, x) => a + x.expired, 0)).toBe(3);
      expect(await h.db.all("SELECT 1 FROM survey_registry_log WHERE kind = 'closed'")).toHaveLength(3);
      expect(await closeDueSurveysAsync(later, h.db)).toEqual({ closed: 0, expired: 0 });
    });

    it("published figures are stored once, however many servers publish at the same moment", async () => {
      const tdp = await person("politician", "TDP");
      const id = await toReview(tdp);
      await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" });
      await call(await person("admin"), "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" });
      await call(tdp, "POST", `/${id}/open`);
      await call(tdp, "POST", `/${id}/close`);
      const after = new Date(NOW.getTime() + 30 * DAY);
      expect(await buildPublishedSnapshot(id, NOW, { marginals: null })).toMatchObject({ status: "blocked" }); // the delay has not passed
      const r = await Promise.all([1, 2, 3, 4].map(() => buildPublishedSnapshot(id, after, { marginals: null })));
      expect(r.filter((x) => x.status === "published")).toHaveLength(1);
      expect(r.filter((x) => x.status === "already_published")).toHaveLength(3);
      expect(new Set(r.map((x) => (x as { sha256: string }).sha256)).size).toBe(1);
      expect(await h.db.all("SELECT 1 FROM survey_results")).toHaveLength(1);
      expect((await getStoredFigures(id))!.sha256).toBe((r[0] as { sha256: string }).sha256);
      expect((await publishDueSurveys(after, { marginals: null })).published).toEqual([]);
      await expect(h.db.run("UPDATE survey_results SET snapshot = '{}'")).rejects.toThrow(/immutable/);
      await expect(h.db.run("DELETE FROM survey_results")).rejects.toThrow(/immutable/);
    });
  });
}
suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
