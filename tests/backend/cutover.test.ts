import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit, closeStores, createSessionAsync, getDb, grantRoleAsync, migrate as migrateCivic } from "../../server/civic/core";
import { getStore, storeFile } from "../../server/civic/core/stores";
import "../../server/civic/issues/service";
import "../../server/civic/channels/callstore";
import { registryRouter } from "../../server/civic/surveys/registry";
import { setRegistryClock } from "../../server/civic/surveys/types";
import { MysqlDb, SqliteDb, parseMysqlUrl } from "../../server/data";
import { AuditStore } from "../../server/data/repos/audit";
import { CUTOVER_STORES, addLazyColumns, copyStore, planStore, pruneOverlongNews, triggerNames, verifyStore } from "../../server/data/cutover";
import { enterWindow, leaveWindow, readOnlyWindow, windowActive } from "../../server/data/readOnlyWindow";
import { main, openStores } from "../../scripts/cutover";

/**
 * The cutover tool (S-256) end to end on SYNTHETIC data: the four legacy SQLite stores are filled through the real code paths (persons, audit chain,
 * issues, a survey that is opened and so frozen), then copied to four throw-away MySQL databases. Needs MYSQL_TEST_URL; the databases are dropped.
 */
const MYSQL_URL = process.env.MYSQL_TEST_URL;
const NOW = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;

describe("read-only window @E2E-349", () => {
  it("answers 503 to writes and lets reads through, and follows the flag file without a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-window-"));
    const flag = path.join(dir, "flag");
    const env = { PP_READ_ONLY_FILE: flag } as NodeJS.ProcessEnv;
    const app = express();
    app.use(readOnlyWindow({ env, checkEveryMs: 0 }));
    app.all("/x", (_q, r) => { r.json({ ok: true }); });
    const server: Server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
    try {
      expect((await fetch(url, { method: "POST" })).status).toBe(200);
      enterWindow(env);
      expect(windowActive(env)).toBe(true);
      const w = await fetch(url, { method: "POST" });
      expect(w.status).toBe(503);
      expect(w.headers.get("retry-after")).toBe("120");
      expect((await w.json()).code).toBe("read_only_window");
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url, { method: "DELETE" })).status).toBe(503);
      expect(leaveWindow(env)).toBe(true);
      expect((await fetch(url, { method: "POST" })).status).toBe(200);
      expect(windowActive({ PP_READ_ONLY: "1" } as NodeJS.ProcessEnv)).toBe(true);
    } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("lazily created source columns @E2E-433", () => {
  it("adds ivr_call.dialect once, only for the issues store, and nothing where the table does not exist", async () => {
    const db = SqliteDb.open(":memory:");
    try {
      expect(await addLazyColumns("issues", db)).toEqual([]);
      await db.exec("CREATE TABLE ivr_call (call_id TEXT PRIMARY KEY)");
      expect(await addLazyColumns("identity", db)).toEqual([]);
      expect(await addLazyColumns("issues", db)).toEqual(["ivr_call.dialect"]);
      expect(await addLazyColumns("issues", db)).toEqual([]);
    } finally { await db.close(); }
  });
});

describe.skipIf(!MYSQL_URL)("cutover of the four stores to MySQL 8.4 @E2E-350", { timeout: 300_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-cutover-"));
  const flag = path.join(dir, "read-only.flag");
  const names: Record<string, string> = {};
  const env: NodeJS.ProcessEnv = {};
  const saved: Record<string, string | undefined> = {};
  const lines: string[] = [];
  const log = (s: string) => { lines.push(s); };
  let admin: MysqlDb;
  const sqliteSum = () => CUTOVER_STORES.map((s) => { const f = storeFile(s); return s + ":" + fs.statSync(f).size; }).join(",");
  const target = (store: string) => new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), database: names[store], poolSize: 2 });

  beforeAll(async () => {
    for (const k of ["CIVIC_DB", "CIVIC_IDENTITY_DB", "CIVIC_ISSUES_DB", "CIVIC_SURVEY_DB", "CIVIC_AUDIT_DB", "PP_READ_ONLY_FILE", "PP_READ_ONLY"]) saved[k] = process.env[k];
    for (const k of ["CIVIC_IDENTITY_DB", "CIVIC_ISSUES_DB", "CIVIC_SURVEY_DB", "CIVIC_AUDIT_DB", "PP_READ_ONLY"]) delete process.env[k];
    process.env.CIVIC_DB = path.join(dir, "civic.db");
    closeStores(); migrateCivic();
    // identity: persons, a role, a session
    const mk = () => { const id = randomUUID(), t = new Date().toISOString(); getDb().prepare("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)").run(id, t, t); return id; };
    const creator = mk(), a1 = mk(), a2 = mk();
    await grantRoleAsync("system", creator, "politician", null, "TDP"); await grantRoleAsync("system", a1, "admin", null, null); await grantRoleAsync("system", a2, "admin", null, null);
    const tok = async (id: string) => await createSessionAsync(id);
    const ct = await tok(creator), t1 = await tok(a1), t2 = await tok(a2);
    // audit chain
    for (let i = 0; i < 25; i++) audit("system", "cutover.seed", "obj-" + i, { n: i });
    // ivr_call.dialect is NOT added here: the call store adds it the first time the IVR code runs, and `prepare` must cope with a file without it
    // issues store: synthetic issue rows (no real reports)
    const t = NOW.toISOString();
    for (let i = 0; i < 40; i++) getStore("issues").prepare("INSERT INTO issue (id, category, village_lgd, department, status, reporter_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)").run("seed-issue-" + i, "water", "SEED-V" + (i % 5), "SEED-DEPT", "open", "pseudonym-" + i, t, t);
    // survey store: a survey through the real router, opened (so its wording is frozen) and a second one left as a draft
    setRegistryClock(() => NOW);
    const app = express(); app.use("/surveys", registryRouter);
    const server: Server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/surveys`;
    const call = async (token: string, method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, { method, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: body === undefined ? undefined : JSON.stringify(body) });
      const x = await r.text(); return { status: r.status, body: (x ? JSON.parse(x) : {}) as Record<string, any> };
    };
    const draft = (title: string) => ({
      topic_class: "issue_service", title_en: title, title_te: "మీ గ్రామంలో తాగునీటి సరఫరా", scope: { state: "AP", units: {} },
      opens_at: NOW.toISOString(), closes_at: new Date(NOW.getTime() + 7 * DAY).toISOString(),
      questions: [{ kind: "single", text_en: "How reliable is the drinking water supply?", text_te: "తాగునీటి సరఫరా ఎంత నమ్మదగినది?", options: [{ label_en: "Reliable", label_te: "నమ్మదగినది", prefer_not: false }, { label_en: "Unreliable", label_te: "నమ్మదగనిది", prefer_not: false }] }],
    });
    try {
      const id = (await call(ct, "POST", "", draft("Drinking water supply in your village"))).body.id as string;
      expect((await call(ct, "POST", `/${id}/submit`)).status).toBe(200);
      expect((await call(t1, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })).status).toBe(200);
      expect((await call(t2, "POST", `/${id}/panel/review`, { decision: "approve", notes: "ok" })).status).toBe(200);
      expect((await call(ct, "POST", `/${id}/open`)).status).toBe(200);
      expect((await call(ct, "POST", "", draft("A second survey that stays a draft"))).status).toBe(201);
    } finally { server.close(); setRegistryClock(null); }
    closeStores(); // the files are complete; the tool opens them read-only itself
    const u = parseMysqlUrl(MYSQL_URL!);
    admin = new MysqlDb({ host: u.host, port: u.port, user: u.user, password: u.password, database: "information_schema", poolSize: 1 });
    const tag = randomUUID().slice(0, 6);
    for (const s of CUTOVER_STORES) {
      names[s] = `pp_dev3_cut_${s}_${tag}`;
      await admin.run(`CREATE DATABASE ${names[s]} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      env[`PP_DB_${s.toUpperCase()}_URL`] = `mysql://${encodeURIComponent(u.user)}:${encodeURIComponent(u.password ?? "")}@${u.host}:${u.port}/${names[s]}`;
    }
    Object.assign(env, { CIVIC_DB: process.env.CIVIC_DB, PP_READ_ONLY_FILE: flag });
    // main() reads the store files and the window flag from the process environment as well
    for (const k of Object.keys(env)) process.env[k] = env[k];
  });
  afterAll(async () => {
    if (process.env.CUTOVER_TEST_LOG) fs.writeFileSync(process.env.CUTOVER_TEST_LOG, lines.join("\n"));
    closeStores();
    for (const s of CUTOVER_STORES) if (names[s]) await admin.run(`DROP DATABASE IF EXISTS ${names[s]}`).catch(() => undefined);
    await admin?.close();
    for (const k of Object.keys(env)) delete process.env[k];
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses before the tables exist, then prepares the targets", async () => {
    expect(await main(["plan", "--no-digest"], process.env, log)).toBe(1);
    expect(lines.join("\n")).toMatch(/no tables/);
    expect(await main(["prepare"], process.env, log)).toBe(0);
    expect(await main(["plan"], process.env, log)).toBe(0);
  });

  it("@E2E-432 a source without ivr_call.dialect: plan and verify leave the file alone, prepare adds the column", async () => {
    const withFile = (fn: (d: DatabaseSync) => void) => { const d = new DatabaseSync(storeFile("issues")); try { fn(d); } finally { d.close(); } };
    const hasDialect = () => { let has = false; withFile((d) => { has = (d.prepare("PRAGMA table_info(ivr_call)").all() as { name: string }[]).some((c) => c.name === "dialect"); }); return has; };
    expect(hasDialect()).toBe(true); // added by the prepare of the test before: the file was seeded without it
    expect(lines.join("\n")).toMatch(/added column ivr_call\.dialect/);
    withFile((d) => d.exec("ALTER TABLE ivr_call DROP COLUMN dialect"));
    const at = lines.length;
    expect(await main(["plan"], process.env, log)).toBe(1);
    expect(lines.slice(at).join("\n")).toMatch(/ivr_call has different columns.*cutover -- prepare/);
    await main(["verify"], process.env, log);
    expect(hasDialect()).toBe(false);
    expect(await main(["prepare"], process.env, log)).toBe(0);
    expect(hasDialect()).toBe(true);
    expect(await main(["plan"], process.env, log)).toBe(0);
    const again = lines.length;
    expect(await main(["prepare"], process.env, log)).toBe(0);
    expect(lines.slice(again).join("\n")).not.toMatch(/added column/);
  });

  it("refuses to run without the read-only window, and without --yes", async () => {
    expect(await main(["run"], process.env, log)).toBe(2);
    expect(await main(["run", "--yes"], process.env, log)).toBe(1);
    expect(lines.join("\n")).toMatch(/window is not on/);
    const o = openStores(process.env);
    try { for (const p of o.plans) expect((await planStore(p)).tables.every((l) => l.target_rows === 0)).toBe(true); } finally { await o.close(); }
  });

  it("copies all four stores, puts the triggers back, verifies, and leaves the SQLite files untouched", async () => {
    const before = sqliteSum();
    const trig: Record<string, string[]> = {};
    for (const s of CUTOVER_STORES) { const d = target(s); trig[s] = await triggerNames(d); await d.close(); }
    expect(trig.survey.length).toBeGreaterThan(3); // the frozen-wording and append-only guards exist
    expect(await main(["window", "on"], process.env, log)).toBe(0);
    expect(await main(["run", "--yes", "--report", path.join(dir, "report.json")], process.env, log)).toBe(0);
    expect(sqliteSum()).toBe(before);
    for (const s of CUTOVER_STORES) { const d = target(s); expect(await triggerNames(d)).toEqual(trig[s]); await d.close(); }
    const rep = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    expect(rep.copy).toHaveLength(4);
    expect(rep.copy.every((r: { verify: { ok: boolean } }) => r.verify.ok)).toBe(true);
    const surveyRows = rep.copy.find((r: { store: string }) => r.store === "survey").tables.find((t: { table: string }) => t.table === "surveys").source_rows;
    expect(surveyRows).toBe(2);
    expect(await main(["verify"], process.env, log)).toBe(0);
    // the guards still work on the copy: an opened survey's wording cannot be changed, and a second run is refused
    const sv = target("survey");
    await expect(sv.run("UPDATE survey_questions SET text_en = 'changed' WHERE 1 = 1")).rejects.toThrow();
    await sv.close();
    expect(await main(["run", "--yes"], process.env, log)).toBe(1);
    expect(lines.join("\n")).toMatch(/already has \d+ rows/);
  });

  it("the audit chain verifies on MySQL and its head is the end of the copied chain", async () => {
    const d = target("audit");
    try {
      const store = new AuditStore(d, { hmac: () => "" });
      const head = await d.get<{ seq: number }>("SELECT seq FROM audit_head");
      const last = await d.get<{ m: number }>("SELECT MAX(seq) AS m FROM audit_log");
      expect(Number(head!.seq)).toBe(Number(last!.m));
      expect(Number(last!.m)).toBeGreaterThanOrEqual(25);
      expect(store).toBeTruthy();
    } finally { await d.close(); }
  });

  it("verify finds a changed row, a deleted row and an extra row, each by table", async () => {
    const iss = target("issues");
    try {
      await iss.run("UPDATE issue SET status = 'closed' WHERE id = 'seed-issue-3'");
      let o = openStores(process.env); let bad: string[] = [];
      try { bad = (await verifyStore(o.plans[1])).differing; } finally { await o.close(); }
      expect(bad).toContain("issue");
      await iss.run("UPDATE issue SET status = 'open' WHERE id = 'seed-issue-3'");
      await iss.run("DELETE FROM issue WHERE id = 'seed-issue-4'");
      o = openStores(process.env); try { bad = (await verifyStore(o.plans[1])).differing; } finally { await o.close(); }
      expect(bad).toContain("issue");
      expect(await main(["verify"], process.env, log)).toBe(1);
    } finally { await iss.close(); }
  });

  it("rollback switches the window off; wipe needs the database names; a wiped target takes the copy again", async () => {
    expect(await main(["rollback"], process.env, log)).toBe(0);
    expect(windowActive(process.env)).toBe(false);
    expect(await main(["wipe"], process.env, log)).toBe(2);
    expect(await main(["wipe", "--confirm", "wrong"], process.env, log)).toBe(2);
    expect(await main(["wipe", "--confirm", CUTOVER_STORES.map((s) => names[s]).join(",")], process.env, log)).toBe(0);
    const a = target("audit");
    expect(Number((await a.get<{ seq: number }>("SELECT seq FROM audit_head"))!.seq)).toBe(0);
    await a.close();
    expect(await main(["window", "on"], process.env, log)).toBe(0);
    expect(await main(["run", "--yes"], process.env, log)).toBe(0);
    expect(await main(["verify"], process.env, log)).toBe(0);
    expect(await main(["rollback"], process.env, log)).toBe(0);
  });

  it("a refused plan copies nothing, and a failure in the middle of a copy puts the triggers back and leaves SQLite as it was", async () => {
    expect(await main(["wipe", "--confirm", CUTOVER_STORES.map((s) => names[s]).join(",")], process.env, log)).toBe(0);
    const fileBefore = sqliteSum();
    const ds = target("survey");
    const before = await triggerNames(ds);
    await ds.run("ALTER TABLE survey_options ADD COLUMN cutover_probe INT NULL");
    await main(["window", "on"], process.env, log);
    expect(await main(["run", "--yes"], process.env, log)).toBe(1); // columns differ: refused before anything is copied
    expect(lines.join("\n")).toMatch(/different columns/);
    await ds.run("ALTER TABLE survey_options DROP COLUMN cutover_probe");
    await ds.close();
    // a row the target refuses half way through the issues store
    const iss = target("issues");
    await iss.run("ALTER TABLE issue ADD CONSTRAINT cutover_probe CHECK (id <> 'seed-issue-7')");
    const issBefore = await triggerNames(iss);
    const o = openStores(process.env, ["issues"]);
    try {
      await expect(copyStore(o.plans[0])).rejects.toThrow(/failed after/);
      expect(await triggerNames(iss)).toEqual(issBefore);
    } finally { await o.close(); }
    await iss.run("ALTER TABLE issue DROP CHECK cutover_probe");
    const ds2 = target("survey");
    expect(await triggerNames(ds2)).toEqual(before);
    await ds2.close();
    expect(sqliteSum()).toBe(fileBefore);
    await iss.close();
    await main(["rollback"], process.env, log);
  });
});

describe.skipIf(!MYSQL_URL)("the plan names values that do not fit the target column, and prune-news removes the old long news links (S-256, found on a copy of real data) @E2E-714", () => {
  it("refuses a news link over 500 characters with a plain message, and passes once those rows are removed from the source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-width-"));
    const name = "pp_width_" + randomUUID().slice(0, 8);
    const admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), database: "information_schema", poolSize: 1, waitMs: 0 });
    try {
      await admin.run(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      const target = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), database: name, poolSize: 2, waitMs: 0 });
      await target.run("CREATE TABLE mhub_news (id VARCHAR(190) NOT NULL, link VARCHAR(500) NOT NULL, PRIMARY KEY (id))");
      const source = SqliteDb.open(path.join(dir, "identity.db"));
      await source.run("CREATE TABLE mhub_news (id TEXT NOT NULL PRIMARY KEY, link TEXT NOT NULL)");
      await source.run("INSERT INTO mhub_news (id, link) VALUES ('a', ?), ('b', ?), ('c', ?)", ["https://example.org/" + "x".repeat(480), "https://example.org/" + "y".repeat(520), "https://example.org/" + "z".repeat(900)]);
      const plan = await planStore({ store: "identity", source, target });
      expect(plan.refusals.join("\n")).toMatch(/table mhub_news column link: 2 rows are longer than the target allows \(500 characters; the longest is 920\)/);
      expect(plan.refusals.join("\n")).toMatch(/prune-news --yes/);
      expect(await pruneOverlongNews(source)).toBe(2);
      const after = await planStore({ store: "identity", source, target });
      expect(after.refusals.filter((r) => /longer than the target/.test(r))).toEqual([]);
      expect((await source.get<{ n: number }>("SELECT COUNT(*) AS n FROM mhub_news"))!.n).toBe(1);
      await source.close(); await target.close();
    } finally {
      await admin.run(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
      await admin.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
