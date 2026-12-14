/**
 * Wires the operational checks and counters into /readyz and /metrics (S-267). server.ts calls installObservability() once.
 *   - one readiness check per civic store (identity, issues, survey, audit): it answers a query and has no pending or drifted migration;
 *   - after the audit log moved to the data layer (PP_AUDIT_STORE=data, S-253): the audit database it now writes to, with its head row. The
 *     per-store check above then only covers the frozen SQLite file. Registered only when switched, so /readyz is unchanged otherwise;
 *   - the idempotency record when it is on MySQL (CIVIC_IDEMPOTENCY_DB_URL), not required either;
 *   - the shared operations store when one is configured. It is NOT required for readiness: without it the API limiter falls back to each
 *     server's own bucket and leased jobs wait, so taking every server out of service for it would turn a late job into an outage;
 *   - database timings (server/data/observe.ts), lease skips and shared limiter fallbacks as metrics.
 * Another module adds its own store with registerReadyCheck (server/obs.ts), for example an object store.
 */
import { activeAuditDb } from "../civic/core";
import { storeMigrationStatus, STORE_NAMES } from "../civic/core/stores";
import { switchedDb, switchedStoreNames } from "../civic/core/switchedStores";
import { dbMetricLines } from "../data/observe";
import { registerMediaChecks } from "../media/health";
import { idempotencyStore } from "../http/idempotency";
import { registerMetrics, registerReadyCheck } from "../obs";
import { sharedConfigured, sharedDb } from "./db";
import { leaseSkips } from "./lease";
import { sharedRateFallbacks } from "./rate";

/** Skips by job. One-off work is named "job:row id": only the job part is a label. */
function leaseSkipLines(): string[] {
  const by = new Map<string, number>();
  for (const [name, n] of leaseSkips()) { const job = name.split(":")[0].replace(/[^A-Za-z0-9_.-]/g, "_"); by.set(job, (by.get(job) ?? 0) + n); }
  return ["# HELP pulse_lease_skips_total Runs this server left to another.", "# TYPE pulse_lease_skips_total counter",
    ...[...by].sort().map(([job, n]) => `pulse_lease_skips_total{job="${job}"} ${n}`)];
}

export function installObservability(env: NodeJS.ProcessEnv = process.env): void {
  for (const store of STORE_NAMES) {
    registerReadyCheck(`${store}Store`, () => {
      const s = storeMigrationStatus(store);
      if (s.pending.length || s.drift.length) throw new Error(`${store} store: ${s.pending.length} pending and ${s.drift.length} changed migration(s)`);
    });
  }
  const auditData = activeAuditDb(); // the switch runs before installObservability (server.ts)
  if (auditData) registerReadyCheck("auditDataStore", async () => { if (!(await auditData.get("SELECT seq FROM audit_head WHERE id = 1"))) throw new Error("audit_head has no row"); });
  for (const store of switchedStoreNames()) { // the stores are switched before this runs, like the audit log
    registerReadyCheck(`${store}DataStore`, async () => { await switchedDb(store)!.get("SELECT COUNT(*) AS n FROM migrations"); });
  }
  if (sharedConfigured(env)) {
    registerReadyCheck("sharedStore", async () => { await (await sharedDb(env)).get("SELECT COUNT(*) AS n FROM migrations"); }, { required: false });
  }
  if (env.CIVIC_IDEMPOTENCY_DB_URL) { // not required: without it only writes that carry an Idempotency-Key fail
    registerReadyCheck("idempotencyStore", async () => { await (await idempotencyStore()).count(); }, { required: false });
  }
  registerMediaChecks(env); // the object store and the content database, when uploads are enabled
  registerMetrics("db", dbMetricLines);
  registerMetrics("leases", leaseSkipLines);
  registerMetrics("sharedRate", () => ["# HELP pulse_shared_rate_fallbacks_total Requests limited by this server alone because the shared store did not answer.",
    "# TYPE pulse_shared_rate_fallbacks_total counter", `pulse_shared_rate_fallbacks_total ${sharedRateFallbacks()}`]);
}
