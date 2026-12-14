/**
 * S-253: the flows moved to auditAsync, run with the audit writer switched to the data layer. From the switch on, the synchronous audit()
 * throws, so a flow that still calls it either fails here or (where the caller swallows the error) leaves its action missing from the new log.
 * Fixtures are made BEFORE the switch.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { audit, auditAsync, auditPrivilegedReadAsync, createSessionAsync, getKeys, grantRoleAsync, migrate, recordConsentAsync, resetDbForTests, revokeRoleAsync, setAnchorSink, useAuditWriter } from "../../server/civic/core";
import { SqliteDb, migrate as migrateData, type Db } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { auditMigrations } from "../../server/data/schema/audit";
import { adminRouter } from "../../server/civic/admin/routes";
import * as pairs from "../../server/civic/assisted/service";
import * as controls from "../../server/civic/assisted/controls";
import { decideSwitch, requestSwitch } from "../../server/civic/assisted/switch";
import { loadDemoGeoAsync, listHamlets, reviewHamlet } from "../../server/civic/geo/service";
import { householdRouter } from "../../server/civic/households/routes";
import { identityRouter } from "../../server/civic/identity/routes";
import { createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import { appeal, clock, confirm, grantRoleAsync as grantOfficer, meToo, moderate, rebuttal, reportIssue, sweep, transition } from "../../server/civic/issues/service";
import { heldQueue as moderationQueue, proposeChange, reviewChange } from "../../server/civic/issues/curation";
import { resetLexiconCache } from "../../server/civic/issues/moderation";
import { purgeExpiredMediaAsync, setMediaScanner, storeMedia } from "../../server/civic/issues/media";
import { resetJobsForTests, runJob, startJobs, stopJobs } from "../../server/civic/jobs";
import { notifyRouter } from "../../server/civic/notify";
import { officersRouter } from "../../server/civic/officers";
import { heldQueue } from "../../server/civic/representatives";
import { auditDb, identityDb } from "../../server/civic/core/asyncBridge";

const T0 = new Date("2026-03-01T10:00:00Z");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "civic-cutover-"));
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0"), Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]), Buffer.alloc(30, 5), Buffer.from([0xff, 0xd9])]);
const saved = { ...process.env };

let server: Server, base = "", log: SqliteDb;

beforeAll(async () => {
  const app = express();
  app.use("/admin", adminRouter);
  app.use("/identity", identityRouter);
  app.use("/households", householdRouter);
  app.use("/notify", express.json(), notifyRouter);
  app.use("/officers", express.json(), officersRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; fs.rmSync(tmp, { recursive: true, force: true }); });

beforeEach(async () => {
  process.env.CIVIC_MEDIA_DIR = path.join(tmp, "media");
  process.env.CIVIC_LEXICON_FILE = path.join(tmp, "lexicon.json");
  process.env.ASSISTED_ENABLED = "1";
  process.env.ASSISTED_SUNSET_DATE = "2999-12-31";
  fs.copyFileSync(path.resolve("data/civic/moderation-lexicon.json"), process.env.CIVIC_LEXICON_FILE);
  resetLexiconCache(); setMediaScanner(null);
  resetDbForTests(); migrate(); await loadDemoGeoAsync();
  clock.now = () => T0;
  log = SqliteDb.open(":memory:");
  await migrateData(log, auditMigrations());
});
afterEach(async () => { stopJobs(); resetJobsForTests(); setAnchorSink(null); useAuditWriter(null); clock.now = () => new Date(); await log.close(); });

const person = async (): Promise<{ id: string; token: string }> => {
  const id = randomUUID(), now = new Date().toISOString();
  await identityDb().run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", [id, now, now]);
  return { id, token: await createSessionAsync(id) };
};
/** The log in use before the switch: the SQLite store, or the MySQL audit database in the MySQL application run. */
let old: Db;
const oldCount = async (): Promise<number> => (await old.get("SELECT COUNT(*) AS c FROM audit_log") as { c: number }).c;
const actions = async (): Promise<string[]> => (await log.all<{ action: string }>("SELECT action FROM audit_log ORDER BY seq")).map((r) => r.action);
const switchWriter = async (): Promise<number> => { old = auditDb(); const n = await oldCount(); useAuditWriter(log); expect(() => audit("x", "y", "z")).toThrow(/auditAsync/); return n; };
async function call(token: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}
/** Every expected action is in the new log, the old log did not grow, and the new chain verifies. */
async function proven(before: number, expected: string[]): Promise<void> {
  const got = await actions();
  for (const a of expected) expect(got, a).toContain(a);
  expect(await oldCount()).toBe(before);
  expect((await new AuditStore(log, getKeys()).verify()).ok).toBe(true);
}

describe("moved audit callers with the writer switched to the data layer (S-253)", () => {
  it("@E2E-410 core, admin, identity, household, notify, officer and representative flows, then account erasure", async () => {
    const admin = await person(), head = await person(), volunteer = await person(), moderator = await person();
    await grantRoleAsync("system", admin.id, "admin");
    await grantRoleAsync("system", volunteer.id, "volunteer");
    await grantOfficer(moderator.id, "moderator", null, null, "Mod");
    const before = await switchWriter();

    await recordConsentAsync(head.id, "signup", "v1");
    await grantRoleAsync("system", head.id, "journalist");
    await revokeRoleAsync("system", head.id, "journalist");
    await auditPrivilegedReadAsync(admin.id, "roles", "test");
    for (const p of ["/admin/roles", "/admin/role-requests", "/notify/admin/orgs", "/notify/admin/senders", "/officers/admin/queue"]) expect((await call(admin.token, "GET", p)).status, p).toBe(200);
    for (const p of ["/identity/attest/requests", "/identity/volunteer/enrolments", "/identity/volunteer/rechecks"]) expect((await call(volunteer.token, "GET", p)).status, p).toBe(200);
    expect((await call(head.token, "DELETE", "/identity/photo")).status).toBe(200);
    await heldQueue(moderator.id);
    await moderationQueue(moderator.id);
    expect((await call(head.token, "POST", "/households")).status).toBe(201);

    const out = await deleteAccountAsync(head.id);
    expect(out.pending_cross_store).toBe(false);
    expect(out.audit_rows_redacted).toBeGreaterThan(0); // the log in use is the one redacted
    expect(await log.all("SELECT seq FROM audit_log WHERE actor LIKE ? OR object LIKE ?", [`%${head.id}%`, `%${head.id}%`])).toEqual([]);
    await proven(before, ["consent.record", "role.grant", "role.revoke", "read.sensitive", "household_dissolved_on_erasure", "audit.redact", "account.delete"]);
  });

  it("@E2E-411 issue, media, lexicon and hamlet flows", async () => {
    const reporter = await createPersonAsync({ phone: "+919876511111", pin: "4821", consentVersion: "v1" });
    const other = await createPersonAsync({ phone: "+919876511112", pin: "4821", consentVersion: "v1" });
    for (const p of [reporter, other]) await identityDb().run("UPDATE persons SET residence_unit='DEMO-V-KLR', residence_declared_at=? WHERE id=?", [T0.toISOString(), p.id]);
    await grantOfficer("off-1", "officer", "Roads and Buildings", "DEMO-M-KLP", "R&B 1");
    await grantOfficer("mod-1", "moderator", null, null, "Mod 1");
    await grantOfficer("mod-2", "moderator", null, null, "Mod 2");
    const before = await switchWriter();

    await storeMedia(reporter.id, jpeg, "image/jpeg", T0);
    expect(await purgeExpiredMediaAsync(new Date(T0.getTime() + 400 * 86_400_000))).toBe(1);
    setMediaScanner({ name: "refuse", scan: async () => ({ ok: false, reason: "test" }) });
    await expect(storeMedia(reporter.id, jpeg, "image/jpeg", T0)).rejects.toThrow(/safety scan/);
    const road = await reportIssue(reporter.id, { category: "roads", village_lgd: "DEMO-V-KLR", description_en: "Pothole outside the school" }, T0);
    await meToo(road.id, other.id, T0);
    for (const to of ["Verified", "Assigned", "Resolved"]) await transition(road.id, "off-1", { to }, T0);
    await confirm(road.id, reporter.id, "confirm", T0);
    await rebuttal(road.id, "off-1", "We are on it", T0);
    const held = await reportIssue(reporter.id, { category: "health", village_lgd: "DEMO-V-KLR", description_en: "Mr Ramesh Kumar took a bribe" }, T0);
    await appeal(held.id, reporter.id, "please look again", T0);
    await moderate(held.id, "mod-1", "approve", T0);
    await reportIssue(reporter.id, { category: "water", village_lgd: "DEMO-V-KLR", description_en: "No drinking water supply here" }, T0);
    await sweep(new Date(T0.getTime() + 60 * 86_400_000)); // the overdue water report escalates
    const yes = await proposeChange("mod-1", { op: "add", list: "abuse.en", term: "zorbleflax" }, T0);
    await reviewChange("mod-2", yes.id, "approve", T0);
    const no = await proposeChange("mod-1", { op: "add", list: "abuse.en", term: "frobnitz" }, T0);
    await reviewChange("mod-2", no.id, "reject", T0);
    const hamlet = (await listHamlets("approved", 1)).items[0] ?? (await listHamlets("unreviewed", 1)).items[0];
    await reviewHamlet(hamlet.id, "mod-1", "reject", "test");

    await proven(before, ["issue.media_upload", "issue.media_purge", "issue.media_rejected", "issue.report", "issue.report_held", "issue.me_too", "issue.transition",
      "issue.confirmation", "issue.rebuttal", "issue.appeal", "issue.release", "issue.escalate", "lexicon.propose", "lexicon.reject", "geo.hamlet.reject"]);
    expect((await actions()).filter((a) => a === "lexicon.approve" || a === "lexicon.apply")).toHaveLength(1);
  });

  it("@E2E-412 assisted participation flows", async () => {
    const coordinator = await person(), reviewer = await person(), admin = await person(), admin2 = await person(), a = await person(), b = await person();
    await grantRoleAsync("system", coordinator.id, "assist_coordinator", "");
    await grantRoleAsync("system", reviewer.id, "assist_reviewer", "");
    for (const p of [admin, admin2]) await grantRoleAsync("system", p.id, "admin");
    for (const p of [a, b]) await grantRoleAsync("system", p.id, "volunteer");
    const before = await switchWriter();
    const ticks = { adult: true, explained: true, willing_self: true, deletion_known: true };
    const record = (text: string) => pairs.recordIssue(a.id, b.id, { category: "water", description_en: text, adult_attested: true, consent_a: ticks, consent_b: ticks }, T0);

    const pair = await pairs.createPair(coordinator.id, { village_lgd: "DEMO-V-KLR", member_a: a.id, member_b: b.id }, T0);
    await pairs.listPairs(coordinator.id);
    await pairs.suspendPair(coordinator.id, pair.id, "checking the pair", T0);
    await controls.reinstatePair(coordinator.id, pair.id, "checked, all well", T0);
    const first = await record("Hand pump stopped working near the school");
    const second = await record("Street lamp by the temple is broken");
    await pairs.reportMisuse(first.receipt_code, "10.0.0.1", T0);
    await pairs.recheckQueue(reviewer.id, 10, T0);
    await pairs.submitRecheck(reviewer.id, first.id, "confirmed", "ok", T0);
    await pairs.deleteByReceipt(first.receipt_code, "10.0.0.1", T0);
    await controls.pairRecords(coordinator.id, pair.id);
    const del = await controls.requestDeletion(coordinator.id, second.id, "the receipt was lost", T0);
    await expect(controls.decideDeletion(coordinator.id, del.id, true, T0)).rejects.toThrow(/different person/);
    await controls.decideDeletion(reviewer.id, del.id, true, T0);
    await controls.setAreaHold(coordinator.id, "DEMO-V-KLR", true, "pause for a check", T0);
    await controls.setAreaHold(coordinator.id, "DEMO-V-KLR", false, "check finished", T0);
    await pairs.suspendPair(coordinator.id, pair.id, "checking again", T0);
    await controls.requestPairReinstate(admin.id, pair.id, "ask for a second admin", T0);
    const sw = await requestSwitch(admin.id, "disable", "test the pause", T0);
    await expect(decideSwitch(admin.id, sw.id, true, T0)).rejects.toThrow(/different admin/);
    await decideSwitch(admin2.id, sw.id, true, T0);

    await proven(before, ["assisted.pair.create", "assisted.pair.suspend", "assisted.pair.reinstate", "assisted.record", "assisted.flagged", "assisted.recheck", "assisted.delete",
      "assisted.delete_request", "assisted.delete_request.self_approval_refused", "assisted.delete_request.approve", "assisted.village.suspend", "assisted.village.resume",
      "assisted.pair.reinstate_request", "assisted.switch.request", "assisted.switch.self_approval_refused", "assisted.switch.approve", "read.sensitive"]);
  });

  it("@E2E-413 the job scheduler records its runs and the chain alarm in the log in use", async () => {
    await auditAsync("system", "a.one", "o"); await auditAsync("system", "a.two", "o");
    const before = await switchWriter();
    await auditAsync("system", "b.one", "o");
    await auditAsync("system", "b.two", "o");
    // The job verifies the log in use, so it is the NEW log that is damaged here (the frozen SQLite one is not looked at any more).
    await log.run("UPDATE audit_log SET meta = '{\"n\":99}' WHERE seq = 1");
    startJobs({ force: true });
    runJob("verifyAuditChain", T0);
    runJob("expireInvites", T0);
    await expect.poll(async () => (await actions()).filter((a) => a === "job.run").length, { timeout: 30_000 }).toBe(2);
    const got = await actions();
    expect(got).toContain("alarm.audit_chain_broken");
    expect(await oldCount()).toBe(before);
    expect((await new AuditStore(log, getKeys()).verify()).ok).toBe(false);
  });
});
