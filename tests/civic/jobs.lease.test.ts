import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { parseMysqlUrl } from "../../server/data";

/**
 * The scheduler with several servers (S-266). Two separately loaded copies of the scheduler stand for two servers: each has its own module
 * state, lease owner id and connection to the one shared store.
 */
type Jobs = typeof import("../../server/civic/jobs");
type Shared = typeof import("../../server/shared/db");
type Core = typeof import("../../server/civic/core");
interface Server { jobs: Jobs; shared: Shared; core: Core }
const servers: Server[] = [];
async function server(): Promise<Server> {
  vi.resetModules();
  const s = { core: await import("../../server/civic/core"), jobs: await import("../../server/civic/jobs"), shared: await import("../../server/shared/db") };
  s.core.resetDbForTests(); s.core.migrate();
  servers.push(s);
  return s;
}
const ENV = ["CIVIC_SHARED_DB", "CIVIC_SHARED_DB_URL", "CIVIC_SHARED_DB_POOL"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(async () => {
  for (const s of servers.splice(0)) { s.jobs.resetJobsForTests(); await s.shared.closeSharedDb(); }
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const T0 = Date.parse("2026-06-01T10:00:00Z");
const HOUR = 3_600_000;
const status = (s: Server, name: string) => s.jobs.jobsStatus().jobs.find((j) => j.name === name)!;
const settled = (s: Server, name: string) => vi.waitFor(() => expect(status(s, name).running).toBe(false), { timeout: 20_000, interval: 10 });

function suite(label: string, setup: () => Promise<() => Promise<void>>): void {
  describe(`two servers on one shared store, ${label} @E2E-321`, { timeout: 120_000 }, () => {
    let teardown: () => Promise<void> = async () => undefined;
    afterEach(async () => { for (const s of servers.splice(0)) { s.jobs.resetJobsForTests(); await s.shared.closeSharedDb(); } await teardown(); teardown = async () => undefined; });

    it("run each due job exactly once, also when their timers are out of phase", async () => {
      teardown = await setup();
      const a = await server(), b = await server();
      const runs: string[] = [];
      let now = T0;
      for (const [s, who] of [[a, "a"], [b, "b"]] as const) s.jobs.startJobs({ force: true, now: () => new Date(now), jobs: [
        { name: "hourly", intervalMs: HOUR, run: (t) => { runs.push(`hourly ${(t.getTime() - T0) / HOUR} ${who}`); } },
        { name: "asyncJob", intervalMs: HOUR, run: async (t) => { await new Promise((r) => setTimeout(r, 20)); runs.push(`asyncJob ${(t.getTime() - T0) / HOUR} ${who}`); } },
      ] });
      const tick = async (s: Server) => { for (const n of ["hourly", "asyncJob"]) s.jobs.runJob(n, new Date(now)); for (const n of ["hourly", "asyncJob"]) await vi.waitFor(() => expect(s.jobs.jobsStatus().jobs.find((j) => j.name === n)?.running).toBe(false), { timeout: 20_000 }); };
      for (let slot = 0; slot < 4; slot++) {
        now = T0 + slot * HOUR;
        await Promise.all([tick(a), tick(b)]); // both at the same moment
        now += HOUR / 2;
        await tick(b); // a server that started half an interval later
      }
      const slots = (n: string) => runs.filter((r) => r.startsWith(n + " ")).map((r) => r.split(" ")[1]).sort();
      expect([status(a, "hourly").lastError, status(b, "hourly").lastError]).toEqual([null, null]);
      expect(slots("hourly")).toEqual(["0", "1", "2", "3"]);
      expect(slots("asyncJob")).toEqual(["0", "1", "2", "3"]);
      expect(status(a, "hourly").runs + status(b, "hourly").runs).toBe(4);
      expect(status(a, "hourly").failures + status(b, "hourly").failures).toBe(0);
    });

    it("per-process checks run on every server", async () => {
      teardown = await setup();
      const a = await server(), b = await server();
      let n = 0;
      for (const s of [a, b]) { s.jobs.startJobs({ force: true, jobs: [{ name: "verifyAuditChain", intervalMs: HOUR, run: () => { n++; } }] }); s.jobs.runJob("verifyAuditChain", new Date(T0)); }
      expect(n).toBe(2);
    });

    it("every default job still succeeds, and the erasure retry claims each pending row older than the grace time", async () => {
      teardown = await setup();
      const a = await server();
      const old = new Date(T0 - 10 * 60_000).toISOString(), fresh = new Date(T0 - 1000).toISOString();
      const ins = a.core.getDb().prepare("INSERT INTO erasure_outbox (id, person_id, subjects, created_at) VALUES (?,?,?,?)");
      ins.run("old-row", "p-gone-1", "[]", old);
      ins.run("fresh-row", "p-gone-2", "[]", fresh); // the server that took the request is still working on it
      a.jobs.startJobs({ force: true, now: () => new Date(T0) });
      a.jobs.runAllJobs(new Date(T0));
      const names = a.jobs.defaultJobs().map((j) => j.name);
      await vi.waitFor(() => expect(a.jobs.jobsStatus().jobs.filter((j) => j.runs === 1).map((j) => j.name).sort()).toEqual([...names].sort()), { timeout: 30_000, interval: 20 });
      expect(a.jobs.jobsStatus().jobs.filter((j) => !j.lastOk).map((j) => `${j.name}: ${j.lastError}`)).toEqual([]);
      expect(status(a, "retryErasureOutbox").lastResult).toEqual({ done: 1, failed: 0, pending: 1 });
    });
  });
}

suite("sqlite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-jobs-"));
  process.env.CIVIC_SHARED_DB = path.join(dir, "shared.db");
  delete process.env.CIVIC_SHARED_DB_URL;
  return async () => { fs.rmSync(dir, { recursive: true, force: true }); };
});
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev2_jb_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const url = new URL(URL_); url.pathname = "/" + name;
    process.env.CIVIC_SHARED_DB_URL = url.toString();
    process.env.CIVIC_SHARED_DB_POOL = "3";
    return async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); };
  });
}

describe("lease store unreachable @E2E-322", () => {
  it("the job is skipped and recorded as failed", async () => {
    process.env.CIVIC_SHARED_DB_URL = "mysql://nobody:nothing@127.0.0.1:1/none";
    const a = await server();
    let ran = 0;
    a.jobs.startJobs({ force: true, jobs: [{ name: "purge", intervalMs: HOUR, run: () => { ran++; } }] });
    expect(a.jobs.runJob("purge", new Date(T0))).toBe(true);
    await settled(a, "purge");
    expect(ran).toBe(0);
    expect(status(a, "purge")).toMatchObject({ lastOk: false, failures: 1, runs: 1, lastError: expect.stringMatching(/lease store unavailable/) });
  }, 60_000);
});

/**
 * Every timer in server/ and how it behaves with several servers. A new timer fails this test until it is classified here (and, if it does
 * work on shared data, run through runExclusive or registerJob).
 */
describe("every timer in server/ is accounted for @E2E-322", () => {
  const TIMERS: Record<string, string> = {
    "server/civic/jobs.ts": "leased: runJob holds the job's lease (all default and registerJob jobs, except PER_PROCESS)",
    "server/civic/issues/service.ts": "leased: the issue sweeper runs under the sweep lease",
    "server/civic/providers/sms.ts": "leased: the SMS retry loop; its other timer is a per-call deadline",
    "server/shared/lease.ts": "the lease heartbeat",
    "server/shared/rate.ts": "the time limit on one shared rate-limit lookup",
    "server/shared/rateStore.ts": "the time limit on one shared counter-store lookup",
    "server/shutdown.ts": "graceful shutdown: forced-exit deadline and idle-connection sweep, both unref; the process exits once the server has closed or the deadline passes",
    "server/obs.ts": "per process: the time limit on one readiness check of this server's own probe",
    "server/civic/providers/keys.ts": "per process: refreshes this process's key cache",
    "server/civic/providers/install.ts": "per process: retries this process's key warm-up",
    "server/civic/surveys/responses.ts": "per process: delays this process's batch flush (the journal flush itself is not yet safe on a shared store: S-252)",
    "server/degraded.ts": "per process: this process's OTP send queue",
    "server/civic/core/index.ts": "per call: back-off sleep between retries",
    "server/civic/providers/awskms.ts": "per call: request deadline",
    "server/civic/providers/stsCredentials.ts": "per call: request deadline on one STS credential refresh",
    "server/civic/providers/mailbrevo.ts": "per call: request deadline",
    "server/civic/providers/mailgeneric.ts": "per call: request deadline",
    "server/civic/providers/numberintel.ts": "per call: request deadline",
    "server/civic/providers/smsgeneric.ts": "per call: request deadline",
    "server/civic/providers/util.ts": "per call: request deadline and sleep",
    "server/data/mysqlAdapter.ts": "per call: back-off sleep before a transaction retry",
    "server/civic/media/scannerSim.ts": "per call: the simulated scanner waits MEDIA_SCANNER_SIM_DELAY_MS (tests only, refused in production)",
    "server/media/s3Store.ts": "per call: the request deadline that aborts a hung object-store call",
    "server/data/readonly.ts": "per process: the deadline on one read of the optional read-only database, and the 1 s heartbeat that checks its lag (every server runs its own)",
  };
  it("lists exactly the files that start a timer", () => {
    const root = path.resolve(__dirname, "../..");
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && /\bset(Interval|Timeout)\(/.test(fs.readFileSync(p, "utf8"))) found.push(path.relative(root, p).replace(/\\/g, "/"));
      }
    };
    walk(path.join(root, "server"));
    expect(found.sort()).toEqual(Object.keys(TIMERS).sort());
  });
});
