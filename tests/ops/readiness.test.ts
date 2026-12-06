import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../server/civic/core";
import { obsRouter, registerReadyCheck, resetObsRegistryForTests, setLogSink, type ReadyDeps } from "../../server/obs";
import { closeSharedDb, sharedDb } from "../../server/shared/db";
import { installObservability } from "../../server/shared/observability";

const deps: ReadyDeps = {
  dbPing: () => undefined,
  migrations: () => ({ registered: 1, applied: 1, pending: [], drift: [] }),
  jobs: () => ({ started: false, alarm: null, jobs: [] }),
  demoProvenance: () => [],
};

let server: Server; let base: string;
let lines: string[] = [];
beforeAll(async () => {
  const app = express();
  app.use(obsRouter(deps, {}));
  server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => { server.close(() => r()); }));
afterEach(() => { resetObsRegistryForTests(); setLogSink(() => undefined); });

const ready = async () => { const r = await fetch(`${base}/readyz`); return { status: r.status, body: await r.json() }; };
const metrics = async () => (await fetch(`${base}/metrics`)).text();

describe("readiness per store @E2E-333", () => {
  it("lists each civic store beside the existing checks, which keep their shape", async () => {
    migrate();
    installObservability({});
    const r = await ready();
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.checks)).toEqual(["db", "migrations", "auditChain", "dataProvenance", "identityStore", "issuesStore", "surveyStore", "auditStore"]);
    for (const k of ["identityStore", "issuesStore", "surveyStore", "auditStore"]) expect(r.body.checks[k]).toEqual({ ok: true });
    expect(r.body.checks.db).toEqual({ ok: true });
    expect(r.body.info).toHaveProperty("degraded");
    const text = await metrics();
    expect(text).toContain('pulse_ready_check{check="auditStore"} 1');
    expect(text).toContain("pulse_ready 1");
    expect(text).toContain("pulse_shared_rate_fallbacks_total 0");
  });

  it("a failing check answers 503 without showing the error to the caller; the log has it once", async () => {
    setLogSink((l) => lines.push(l));
    lines = [];
    let broken = true;
    registerReadyCheck("objectStore", async () => { if (broken) throw new Error("connect ECONNREFUSED secret-host.internal:9000"); });
    const first = await ready();
    expect(first.status).toBe(503);
    expect(first.body.ok).toBe(false);
    expect(first.body.checks.objectStore).toEqual({ ok: false, detail: "failed" });
    expect(JSON.stringify(first.body)).not.toContain("secret-host");
    expect(await metrics()).toContain('pulse_ready_check{check="objectStore"} 0');
    expect(lines.filter((l) => l.includes("readiness check failing"))).toHaveLength(1);
    broken = false;
    expect((await ready()).status).toBe(200);
    expect(lines.some((l) => l.includes("readiness check recovered"))).toBe(true);
  });

  it("a check that does not answer is reported as timed out, and probes share the one running call", async () => {
    let calls = 0;
    registerReadyCheck("slowStore", () => { calls++; return new Promise(() => undefined); }, { timeoutMs: 60 });
    const [a, b] = await Promise.all([ready(), ready()]);
    expect([a.status, b.status]).toEqual([503, 503]);
    expect(a.body.checks.slowStore).toEqual({ ok: false, detail: "timed out" });
    expect(calls).toBe(1);
  });

  it("refuses to replace a built-in check", () => {
    expect(() => registerReadyCheck("auditChain", () => undefined)).toThrow(/not allowed/);
    expect(() => registerReadyCheck('x"y', () => undefined)).toThrow(/not allowed/);
  });
});

describe("readiness of the shared operations store @E2E-333", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ready-"));
  afterAll(async () => { await closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("is checked and counted when configured", async () => {
    const env = { CIVIC_SHARED_DB: path.join(dir, "shared.db") };
    migrate();
    await sharedDb(env);
    installObservability(env);
    const r = await ready();
    expect(r.status).toBe(200);
    expect(r.body.checks.sharedStore).toEqual({ ok: true, required: false });
    expect(await metrics()).toMatch(/pulse_db_queries_total\{store="shared"\} [1-9]/);
  });

  it("shows as failing without taking the server out of service", async () => {
    await closeSharedDb();
    const notADirectory = path.join(dir, "file");
    fs.writeFileSync(notADirectory, "x");
    const env = { CIVIC_SHARED_DB: path.join(notADirectory, "shared.db") };
    installObservability(env);
    const r = await ready();
    expect(r.status).toBe(200);
    expect(r.body.checks.sharedStore).toEqual({ ok: false, detail: "failed", required: false });
    expect(await metrics()).toContain('pulse_ready_check{check="sharedStore"} 0');
  });
});
