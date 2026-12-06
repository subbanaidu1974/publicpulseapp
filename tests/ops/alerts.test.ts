import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { obsRouter, registerReadyCheck, requestContext, resetMetricsForTests, resetObsRegistryForTests, setLogSink, type ReadyDeps } from "../../server/obs";
import { ALERT_RULES, evaluateAlerts, parseMetrics } from "../../server/shared/alerts";

const healthy = `# TYPE pulse_ready gauge
pulse_ready 1
pulse_ready_check{check="db"} 1
pulse_audit_chain_alarm 0
pulse_job_last_ok{job="sweep"} 1
pulse_http_requests_total{route="api",status="2xx"} 100
pulse_http_request_duration_seconds_bucket{route="api",le="1"} 100
pulse_http_request_duration_seconds_count{route="api"} 100
pulse_db_slow_queries_total{store="shared"} 0
pulse_shared_rate_fallbacks_total 0
`;
const ids = (text: string, earlier: string | null = null) => evaluateAlerts(text, earlier).map((f) => f.id);

describe("alert rules @E2E-335", () => {
  it("parses labelled samples and stays quiet on a healthy scrape", () => {
    expect(parseMetrics(healthy)).toContainEqual({ name: "pulse_job_last_ok", labels: { job: "sweep" }, value: 1 });
    expect(ids(healthy)).toEqual([]);
  });

  it("fires for readiness, checks, audit chain, jobs, slow queries and fallbacks", () => {
    const bad = healthy.replace("pulse_ready 1", "pulse_ready 0").replace('check="db"} 1', 'check="db"} 0').replace("alarm 0", "alarm 1")
      .replace('job="sweep"} 1', 'job="sweep"} 0').replace('store="shared"} 0', 'store="shared"} 21').replace("fallbacks_total 0", "fallbacks_total 2");
    expect(ids(bad)).toEqual(["not-ready", "check-failing", "audit-chain", "job-failing", "slow-queries", "shared-limit-fallback"]);
    expect(evaluateAlerts(bad).find((f) => f.id === "job-failing")!.series).toBe('pulse_job_last_ok{job="sweep"}');
  });

  it("treats missing readiness as an alert", () => {
    expect(ids("")).toEqual(["not-ready"]);
  });

  it("rates counters between two scrapes, with a floor on traffic, and survives a restart", () => {
    const at = (ok: number, errors: number, fast: number) => `pulse_ready 1
pulse_http_requests_total{route="api",status="2xx"} ${ok}
pulse_http_requests_total{route="api",status="5xx"} ${errors}
pulse_http_request_duration_seconds_bucket{route="api",le="1"} ${fast}
pulse_http_request_duration_seconds_count{route="api"} ${ok + errors}
pulse_shared_rate_fallbacks_total 5
`;
    expect(ids(at(1000, 100, 1100), at(900, 100, 1000))).toEqual([]); // old errors and old fallbacks do not fire again
    expect(ids(at(1090, 110, 1200), at(1000, 100, 1100))).toEqual(["server-errors"]);
    expect(ids(at(1010, 105, 1115), at(1000, 100, 1100))).toEqual([]); // 15 requests: under the floor
    expect(ids(at(2000, 100, 2000), at(1000, 100, 1100))).toEqual(["slow-requests"]);
    expect(ids(at(30, 10, 40), at(1000, 100, 1100))).toContain("server-errors"); // counters went down: judged from the restart
  });

  it("every rule has its own id", () => {
    expect(new Set(ALERT_RULES.map((r) => r.id)).size).toBe(ALERT_RULES.length);
  });
});

describe("alert script against a running /metrics @E2E-335", { timeout: 90_000 }, () => {
  const deps: ReadyDeps = { dbPing: () => undefined, migrations: () => ({ registered: 1, applied: 1, pending: [], drift: [] }), jobs: () => ({ started: true, alarm: null, jobs: [] }), demoProvenance: () => [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alerts-"));
  let server: Server | undefined;
  afterAll(async () => { resetObsRegistryForTests(); resetMetricsForTests(); if (server) await new Promise((r) => server!.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });

  const run = (args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.resolve("scripts/check-alerts.ts"), ...args], { env: { ...process.env, METRICS_TOKEN: "" } });
    let out = "";
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });

  it("exits 0 when healthy, 1 when a check fails, 2 when the metrics cannot be read", async () => {
    setLogSink(() => undefined);
    const app = express();
    app.use(requestContext());
    app.use(obsRouter(deps, {}));
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ok = await run(["--url", url + "/metrics"]);
    expect(ok.out).toContain("none firing");
    expect(ok.code).toBe(0);
    registerReadyCheck("objectStore", () => { throw new Error("down"); });
    const bad = await run(["--url", url + "/metrics"]);
    expect(bad.out).toContain("not-ready");
    expect(bad.out).toContain('pulse_ready_check{check="objectStore"}');
    expect(bad.code).toBe(1);
    expect((await run(["--url", url + "/nothing"])).code).toBe(2);
    const file = path.join(dir, "m.txt");
    fs.writeFileSync(file, healthy);
    expect((await run(["--file", file])).code).toBe(0);
  });
});
