/**
 * Job scheduler (S-66). Registers the periodic civic jobs and runs them on unref'd intervals. Disabled when NODE_ENV=test or
 * CIVIC_JOBS=0. start/stop are idempotent; a job never overlaps itself; a failing job never stops the others. Every run writes an
 * audit entry and updates the per-job status table (jobsStatus / GET /api/v1/civic/ops/jobs).
 * verifyAuditChain breakage raises an alarm: an audit entry plus `alarm` in the status until a later verification passes.
 * The issue `sweep` job defers to startIssueSweeper when that timer is running, so the sweep is never double-run.
 * Several servers (S-266): with a shared store configured (server/shared/db.ts) a job runs only on the server that holds its lease, once per
 * interval; if the lease store cannot be reached the job is not run and is recorded as failed. Jobs in PER_PROCESS report on the process
 * itself and run everywhere. Without a shared store nothing changes. tests/civic/jobs.lease.test.ts lists every timer in server/.
 */
import { anchorAuditHead, anchorAuditHeadAsync, auditAsync, auditWriterActive, drainErasureOutboxAsync, pendingErasureCountAsync, verifyAuditChain, verifyAuditChainAsync, type AuditVerification } from "./core";
import { purgeExpiredAsync } from "./identity/service";
import { expirePendingEnrolmentsAsync } from "./identity/enrolment";
import { eraseDependentsAt18, expireInvites } from "./households/routes";
import { purgeExpiredMediaAsync } from "./issues/media";
import { isIssueSweeperRunning, sweep } from "./issues/service";
import { closeDueSurveysAsync } from "./surveys/registry";
import { identityDb } from "./core/asyncBridge";
import { ErasureQueue } from "../data/repos/erasureQueue";
import { sharedConfigured } from "../shared/db";
import { runExclusive } from "../shared/lease";

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export interface JobDef {
  name: string; intervalMs: number; run: (now: Date) => unknown;
  /** Run once this long after the scheduler starts, and every interval from then on. */
  runAtStartMs?: number;
}
export interface JobStatus {
  name: string; intervalMs: number; running: boolean; runs: number; failures: number;
  lastRunAt: string | null; lastOk: boolean | null; lastError: string | null; lastResult: unknown;
}
export interface JobsStatus { started: boolean; alarm: { kind: "audit_chain_broken"; at: string; detail: string } | null; jobs: JobStatus[] }

let clockFn: () => Date = () => new Date();
let alarm: JobsStatus["alarm"] = null;
const table = new Map<string, JobStatus>();
let defs: JobDef[] = [];
let timers: ReturnType<typeof setInterval>[] = [];
let started = false;

/** Each of these sets state of THIS process (the alarm and the flag shown by /readyz), so every server runs them. */
export const PER_PROCESS: ReadonlySet<string> = new Set(["verifyAuditChain", "dataFreshness"]);
/** A younger erasure is still being worked inline by the server that accepted it. */
export const ERASURE_CLAIM_GRACE_MS = MIN;

/** With several servers, each pending erasure row is claimed before it is worked, so two servers never work one row. */
async function drainClaimed(now: Date): Promise<{ done: number; failed: number; pending: number }> {
  let done = 0, failed = 0;
  for (const id of await new ErasureQueue(identityDb()).dueIds(new Date(now.getTime() - ERASURE_CLAIM_GRACE_MS).toISOString())) {
    const r = await runExclusive("erasure:" + id, { intervalMs: 0, once: true, now: () => clockFn().getTime() }, () => drainErasureOutboxAsync(id));
    if (r.ran) { done += r.value.done; failed += r.value.failed; }
  }
  return { done, failed, pending: await pendingErasureCountAsync() };
}

const short = (m: string) => m.replace(/\s+/g, " ").slice(0, 200);

export function defaultJobs(): JobDef[] {
  return [...baseJobs(), ...extraJobs];
}

/** Register an additional periodic job (call at module load; a name is registered once). */
export function registerJob(def: JobDef): void { if (!extraJobs.some((j) => j.name === def.name)) extraJobs.push(def); }
const extraJobs: JobDef[] = [];

function baseJobs(): JobDef[] {
  return [
    { name: "purgeExpired", intervalMs: 6 * HOUR, run: (now) => purgeExpiredAsync(now) },
    { name: "eraseDependentsAt18", intervalMs: DAY, run: async (now) => ({ erased: await eraseDependentsAt18(now) }) },
    { name: "expireInvites", intervalMs: HOUR, run: async (now) => { await expireInvites(now.getTime()); return { pendingEnrolmentsExpired: await expirePendingEnrolmentsAsync(now) }; } },
    // S-74: the second step of account erasure (issue-store unlinking, audit redaction) is retried until it succeeds.
    { name: "retryErasureOutbox", intervalMs: 5 * MIN, run: async (now) => { if (sharedConfigured()) return drainClaimed(now); const r = await drainErasureOutboxAsync(); return { done: r.done, failed: r.failed, pending: await pendingErasureCountAsync() }; } },
    {
      name: "anchorAuditHead", intervalMs: HOUR, run: () => {
        const seqOf = (a: { seq: number } | null) => (a ? { seq: a.seq } : { seq: null });
        // After the audit cutover (S-253) the head is read from the data layer; the synchronous form refuses to run.
        return auditWriterActive() ? anchorAuditHeadAsync().then(seqOf) : seqOf(anchorAuditHead());
      },
    },
    {
      name: "verifyAuditChain", intervalMs: HOUR, run: (now) => {
        const done = (v: AuditVerification) => {
          if (!v.ok) {
            const detail = short(`${v.reason ?? "chain verification failed"} at seq ${v.brokenAt ?? v.anchorMismatch ?? "?"}`);
            alarm = { kind: "audit_chain_broken", at: now.toISOString(), detail };
            void auditAsync("system", "alarm.audit_chain_broken", "audit_log", { detail }).catch(() => { /* the alarm stays in the status */ });
            throw new Error(detail);
          }
          alarm = null;
          return { checked: v.checked };
        };
        return auditWriterActive() ? verifyAuditChainAsync().then(done) : done(verifyAuditChain());
      },
    },
    { name: "closeDueSurveys", intervalMs: MIN, run: (now) => closeDueSurveysAsync(now) }, // Pulse Surveys close at closes_at
    { name: "purgeExpiredMedia", intervalMs: HOUR, run: async (now) => ({ purged: await purgeExpiredMediaAsync(now) }) },
    {
      name: "sweep", intervalMs: Math.max(1000, Number(process.env.CIVIC_SWEEP_INTERVAL_MS) || 10 * MIN), run: (now) => {
        if (process.env.CIVIC_SWEEP === "0") return { skipped: "CIVIC_SWEEP=0" };
        if (isIssueSweeperRunning()) return { skipped: "owned by the issue sweeper" };
        return sweep(now).then((s) => ({ confirmed: s.confirmed.length, reopened: s.reopened.length, escalated: s.escalated.length, mediaPurged: s.mediaPurged }));
      },
    },
  ];
}

function ensure(d: JobDef): JobStatus {
  let s = table.get(d.name);
  if (!s) { s = { name: d.name, intervalMs: d.intervalMs, running: false, runs: 0, failures: 0, lastRunAt: null, lastOk: null, lastError: null, lastResult: null }; table.set(d.name, s); }
  s.intervalMs = d.intervalMs;
  return s;
}

/** Run one job now (no overlap). Returns false when it is unknown or already running. Never throws. */
export function runJob(name: string, now: Date = clockFn()): boolean {
  const d = defs.find((x) => x.name === name);
  if (!d) return false;
  const s = ensure(d);
  if (s.running) return false;
  s.running = true;
  const t0 = Date.now();
  const done = (ok: boolean, result: unknown, error: unknown): void => {
    if (ok) { s.lastOk = true; s.lastError = null; s.lastResult = result ?? null; }
    else { s.lastOk = false; s.lastError = short((error as Error)?.message ?? String(error)); s.failures++; }
    s.running = false; s.runs++; s.lastRunAt = now.toISOString();
    // Not awaited: runJob is synchronous. Until the audit cutover the entry is written before auditAsync returns.
    void auditAsync("system", "job.run", "job:" + name, { ok: s.lastOk, error: s.lastError, ms: Date.now() - t0 }).catch(() => { /* audit must not break a job */ });
  };
  const body = (settled: () => void): void => {
    const end = (ok: boolean, result: unknown, error: unknown): void => { done(ok, result, error); settled(); };
    let result: unknown;
    try { result = d.run(now); } catch (e) { end(false, null, e); return; }
    // A job on the async data layer returns a promise: it stays "running" until it settles, then records the same way. Synchronous jobs finish here, as before.
    if (result instanceof Promise) { result.then((r) => end(true, r, null), (e) => end(false, null, e)); return; }
    end(true, result, null);
  };
  // The sweep job only reports "owned by the issue sweeper" when that timer runs here: it must not take the lease the sweeper needs.
  const local = PER_PROCESS.has(d.name) || (d.name === "sweep" && isIssueSweeperRunning());
  if (local || !sharedConfigured()) { body(() => undefined); return true; }
  // The lease is timed on the scheduler's clock, starting at this run's own time.
  const offset = now.getTime() - clockFn().getTime();
  runExclusive(d.name, { intervalMs: d.intervalMs, now: () => clockFn().getTime() + offset }, () => new Promise<void>((r) => body(r)))
    .then((r) => { if (!r.ran) s.running = false; }, (e) => done(false, null, e));
  return true;
}

export function runAllJobs(now: Date = clockFn()): void { for (const d of defs) runJob(d.name, now); }

/** Start the scheduler. Idempotent. Returns true when running; false when disabled (NODE_ENV=test, CIVIC_JOBS=0). */
export function startJobs(opts: { jobs?: JobDef[]; now?: () => Date; force?: boolean } = {}): boolean {
  if (!opts.force && (process.env.NODE_ENV === "test" || process.env.CIVIC_JOBS === "0")) return false;
  if (started) return true;
  defs = opts.jobs ?? defaultJobs();
  clockFn = opts.now ?? (() => new Date());
  for (const d of defs) {
    ensure(d);
    const at = timers.length;
    const every = (ms: number, run: () => void) => { const t = setInterval(run, Math.max(10, ms)); t.unref(); return t; };
    const usual = () => every(d.intervalMs, () => runJob(d.name));
    // one timer per job: a job with a first run starts on a short timer, which the usual interval replaces when it fires
    timers.push(d.runAtStartMs === undefined ? usual() : every(d.runAtStartMs, () => { clearInterval(timers[at]); timers[at] = usual(); runJob(d.name); }));
  }
  started = true;
  return true;
}

export function stopJobs(): void {
  for (const t of timers) clearInterval(t);
  timers = []; started = false; defs = []; clockFn = () => new Date();
}

/** Tests only: stop and forget all status. */
export function resetJobsForTests(): void { stopJobs(); table.clear(); alarm = null; }

export const jobsRunning = () => started;

/** Status table for ops: names, timings, last result/error text only (no secrets, no row data). */
export function jobsStatus(): JobsStatus {
  return { started, alarm, jobs: [...table.values()].map((s) => ({ ...s })) };
}
