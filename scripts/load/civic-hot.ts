/**
 * Civic read hot paths against a local server (S-271). Localhost only, a fresh production bundle per run, the SQLite stores (the application does
 * not run on MySQL yet, see docs/backend/CUTOVER.md).
 *
 *   npm run load:civic            full run (about 40 seconds)
 *   npm run load:civic -- --smoke   few seconds
 *
 * Paths: the open surveys list, the survey registry log, the consultations list and the geography search. All are public reads. The server runs
 * with the edge limiter raised and each request carries its own X-Forwarded-For (TRUST_PROXY=1), so the per-IP public limits of the routes (for
 * example 120 per minute on the surveys list) do not bind and the numbers are the application's, not the limiters'. A run PASSES when there is no 5xx, no connection error and
 * no timeout. The latency figures are printed for comparison between two runs on the SAME machine; the budgets below are PROPOSED, not agreed:
 * p95 under 250 ms at 50 connections on a developer laptop. Nobody has signed them, and no production-like machine has been measured.
 */
import { fmt, isMain, randIp, runLoad, startServer, type Stats } from "./harness";

export interface HotResult { path: string; stats: Stats; ok: boolean; withinProposedBudget: boolean }
const PATHS = ["/api/v1/civic/surveys", "/api/v1/civic/surveys/registry/log", "/api/v1/civic/consultations", "/api/v1/civic/geo/search?q=village"];
const RAISED = { RATE_LIMIT_BURST: "1000000000", RATE_LIMIT_PER_SEC: "1000000000", TRUST_PROXY: "1" };
export const PROPOSED_P95_MS = 250; // proposed, not agreed

export async function runCivicHot(opts: { smoke?: boolean } = {}): Promise<HotResult[]> {
  const smoke = !!opts.smoke;
  const srv = await startServer(RAISED);
  const out: HotResult[] = [];
  try {
    for (const p of PATHS) {
      const stats = await runLoad({ url: srv.base + p, connections: smoke ? 10 : 50, duration: smoke ? 2 : 8, requests: [{ method: "GET", path: p, setupRequest: (r: any) => { r.headers = { ...(r.headers ?? {}), "x-forwarded-for": randIp() }; return r; } }] });
      out.push({ path: p, stats, ok: stats.fiveXX === 0 && stats.errors === 0 && stats.timeouts === 0, withinProposedBudget: stats.p95 <= PROPOSED_P95_MS });
    }
  } finally { await srv.stop(); }
  return out;
}

/** Process exit code: 0 only when every path is ok (no 5xx, no connection error, no timeout). The p95 figure is informational and never counts. */
export const exitCode = (rs: HotResult[]): number => (rs.every((r) => r.ok) ? 0 : 1);

export const report = (rs: HotResult[]): string => rs.map((r) => `${r.ok ? "PASS" : "FAIL"}  GET ${r.path}\n  ${fmt(r.stats)}\n  proposed p95 budget ${PROPOSED_P95_MS} ms (not agreed): ${r.withinProposedBudget ? "within" : "OVER"}`).join("\n");

if (isMain(import.meta.url)) {
  const rs = await runCivicHot({ smoke: process.argv.includes("--smoke") });
  console.log(report(rs));
  process.exit(exitCode(rs));
}
