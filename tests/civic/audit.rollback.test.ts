/**
 * T-26 and docs/STORES.md: an action never commits without its audit row. Each flow is run while the audit log cannot be written, must leave
 * nothing behind, and must then succeed (with its entry) once the log is back, so the entry cannot be lost behind an "already done".
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionAsync, grantRoleAsync, migrate, resetDbForTests, revokeRoleAsync, useAuditWriter } from "../../server/civic/core";
import type { RoleName } from "../../server/civic/core";
import { SqliteDb } from "../../server/data";
import { broadcastRouter } from "../../server/civic/broadcast";
import { consultationsRouter } from "../../server/civic/consultations";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { clock, grantRoleAsync as grantOfficer } from "../../server/civic/issues/service";
import { proposeChange, reviewChange } from "../../server/civic/issues/curation";
import { resetLexiconCache } from "../../server/civic/issues/moderation";
import { registryRouter } from "../../server/civic/surveys/registry";
import { setRegistryClock } from "../../server/civic/surveys/types";
import { codeHeaders, withCode } from "./notify/helpers";
import { draft as billDraft } from "./consultations/helpers";
import { auditDb, identityDb, issuesDb, surveyDb } from "../../server/civic/core/asyncBridge";

const T0 = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "civic-auditroll-"));
const saved = { ...process.env };
let server: Server, base = "";

beforeAll(async () => {
  const app = express();
  app.use("/broadcast", broadcastRouter);
  app.use("/consultations", consultationsRouter);
  app.use("/surveys", registryRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(async () => {
  process.env.CIVIC_LEXICON_FILE = path.join(tmp, "lexicon.json");
  fs.copyFileSync(path.resolve("data/civic/moderation-lexicon.json"), process.env.CIVIC_LEXICON_FILE);
  resetLexiconCache();
  resetDbForTests(); migrate(); await loadDemoGeoAsync();
  setRegistryClock(() => T0); clock.now = () => T0;
});
afterEach(() => { useAuditWriter(null); setRegistryClock(null); clock.now = () => new Date(); delete process.env.CIVIC_LEXICON_ADD_APPROVALS; });

const person = async (role?: RoleName, dept?: string): Promise<{ id: string; token: string }> => {
  const id = randomUUID(), now = new Date().toISOString();
  await identityDb().run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", [id, now, now]);
  if (role) await grantRoleAsync("system", id, role, null, dept ?? null);
  return { id, token: await createSessionAsync(id) };
};
const bridges = { identity: identityDb, survey: surveyDb, issues: issuesDb, audit: auditDb };
const rows = async (store: keyof typeof bridges, sql: string, ...p: string[]): Promise<number> => Number((await bridges[store]().get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${sql}`, p))!.c);
const logged = (action: string): Promise<number> => rows("audit", "audit_log WHERE action = ?", action);
/** Run `fn` while the audit log refuses every write. */
async function withoutAuditLog(fn: () => Promise<void>): Promise<void> {
  await auditDb().exec("ALTER TABLE audit_log RENAME TO audit_log_off");
  try { await fn(); } finally { await auditDb().exec("ALTER TABLE audit_log_off RENAME TO audit_log"); }
}
async function post(token: string, p: string, body: unknown = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token, ...codeHeaders(token) }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

describe("a failed audit write leaves nothing committed @E2E-416", () => {
  it("role grant and revoke", async () => {
    const admin = await withCode(await person("admin")), p = await person();
    const held = () => rows("identity", "roles WHERE person_id = ? AND role = 'moderator'", p.id);
    await withoutAuditLog(async () => { await expect(grantRoleAsync(admin.id, p.id, "moderator")).rejects.toThrow(/audit_log/); });
    expect(await held()).toBe(0);
    await grantRoleAsync(admin.id, p.id, "moderator");
    expect([await held(), await logged("role.grant") > 0]).toEqual([1, true]);
    await withoutAuditLog(async () => { await expect(revokeRoleAsync(admin.id, p.id, "moderator")).rejects.toThrow(/audit_log/); });
    expect(await held()).toBe(1);
    await revokeRoleAsync(admin.id, p.id, "moderator");
    expect([await held(), await logged("role.revoke")]).toEqual([0, 1]);
  });

  it("the same with the audit writer switched to the data layer", async () => {
    const admin = await withCode(await person("admin")), p = await person();
    const broken = SqliteDb.open(":memory:"); // no audit tables: every append fails
    useAuditWriter(broken);
    try {
      await expect(grantRoleAsync(admin.id, p.id, "moderator")).rejects.toThrow(/audit_head/);
      expect(await rows("identity", "roles WHERE person_id = ?", p.id)).toBe(0);
      expect((await post(admin.token, "/broadcast/admin", POLL)).status).toBe(500);
      expect(await rows("survey", "bpoll_polls")).toBe(0);
    } finally { await broken.close(); }
  });

  it("lexicon reject, approve and apply, including the lexicon file", async () => {
    process.env.CIVIC_LEXICON_ADD_APPROVALS = "2";
    const mod = async () => { const p = await person(); await grantOfficer(p.id, "moderator", null, null, "Mod"); return p.id; };
    const proposer = await mod(), a = await mod(), b = await mod();
    const file = () => fs.readFileSync(process.env.CIVIC_LEXICON_FILE!, "utf8");
    const first = (await proposeChange(proposer, { op: "add", list: "abuse.en", term: "zzqqterm" })).id;
    const second = (await proposeChange(proposer, { op: "add", list: "abuse.en", term: "yywwterm" })).id;
    const row = async (id: string) => await issuesDb().get("SELECT status, approvals FROM lexicon_change WHERE id = ?", [id]) as { status: string; approvals: string };

    await withoutAuditLog(async () => { await expect(reviewChange(a, second, "reject")).rejects.toThrow(/audit_log/); });
    expect((await row(second)).status).toBe("pending");
    expect(await reviewChange(a, second, "reject")).toMatchObject({ status: "rejected" });

    await withoutAuditLog(async () => { await expect(reviewChange(a, first, "approve")).rejects.toThrow(/audit_log/); });
    expect(await row(first)).toMatchObject({ status: "pending", approvals: "[]" });
    expect(await reviewChange(a, first, "approve")).toMatchObject({ status: "pending", approvals: 1 });

    const before = file();
    await withoutAuditLog(async () => { await expect(reviewChange(b, first, "approve")).rejects.toThrow(/audit_log/); });
    expect((await row(first)).status).toBe("pending");
    expect(file()).toBe(before);
    expect(await reviewChange(b, first, "approve")).toMatchObject({ status: "applied" });
    expect(file()).toContain("zzqqterm");
    expect([await logged("lexicon.reject"), await logged("lexicon.approve"), await logged("lexicon.apply")]).toEqual([1, 1, 1]);
  });

  it("broadcast poll open and close", async () => {
    const admin = await withCode(await person("admin"));
    await withoutAuditLog(async () => { expect((await post(admin.token, "/broadcast/admin", POLL)).status).toBe(500); });
    expect(await rows("survey", "bpoll_polls")).toBe(0);
    const made = await post(admin.token, "/broadcast/admin", POLL);
    expect(made.status).toBe(201);
    const open = () => rows("survey", "bpoll_polls WHERE status = 'open'");
    await withoutAuditLog(async () => { expect((await post(admin.token, `/broadcast/admin/${made.body.id}/close`)).status).toBe(500); });
    expect(await open()).toBe(1);
    expect((await post(admin.token, `/broadcast/admin/${made.body.id}/close`)).status).toBe(200);
    expect(await open()).toBe(0);
  });

  it("consultation create and submit", async () => {
    const officer = await person("officer", "Agriculture");
    await withoutAuditLog(async () => { expect((await post(officer.token, "/consultations", billDraft())).status).toBe(500); });
    expect([await rows("survey", "consultations"), await rows("survey", "consultation_log")]).toEqual([0, 0]);
    const made = await post(officer.token, "/consultations", billDraft());
    expect(made.status).toBe(201);
    const drafts = async () => await rows("survey", "consultations WHERE status = 'draft'");
    await withoutAuditLog(async () => { expect((await post(officer.token, `/consultations/${made.body.id}/submit`)).status).toBe(500); });
    expect(await drafts()).toBe(1);
    expect((await post(officer.token, `/consultations/${made.body.id}/submit`)).status).toBe(200);
    expect([await drafts(), await logged("consultation.submit")]).toEqual([0, 1]);
  });

  it("survey create", async () => {
    const officer = await person("officer", "Agriculture");
    const opt = (en: string) => ({ label_en: en, label_te: "ఎంపిక " + en, prefer_not: false });
    const survey = {
      topic_class: "issue_service", title_en: "Drinking water supply in your village", title_te: "మీ గ్రామంలో తాగునీటి సరఫరా",
      scope: { state: "AP", units: { district: ["520"] } }, opens_at: T0.toISOString(), closes_at: new Date(T0.getTime() + 7 * DAY).toISOString(),
      questions: [{ kind: "single", text_en: "How reliable is the drinking water supply in your village?", text_te: "మీ గ్రామంలో తాగునీటి సరఫరా ఎంత నమ్మదగినది?", options: [opt("Reliable"), opt("Unreliable")] }],
    };
    await withoutAuditLog(async () => { expect((await post(officer.token, "/surveys", survey)).status).toBe(500); });
    expect(await rows("survey", "surveys")).toBe(0);
    expect((await post(officer.token, "/surveys", survey)).status).toBe(201);
    expect(await rows("survey", "surveys")).toBe(1);
  });
});

const POLL = {
  title_en: "Water supply in your village",
  questions: [{ kind: "single", text_en: "How reliable is your drinking water?", options: [{ label_en: "Reliable" }, { label_en: "Not reliable" }] }],
};
