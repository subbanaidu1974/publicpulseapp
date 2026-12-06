/**
 * Query budget for published survey figures (S-32). Figures are served from ONE immutable precomputed snapshot per survey, identical
 * for every caller, and slices are never computed per request: so a caller cannot difference a suppressed cell out of differently
 * sliced queries by construction. The budget below only limits scraping and abuse of the endpoint: per caller (hashed IP bucket and,
 * when the request is authenticated, the person) and globally, per survey per UTC day. Counters hold hashes, never IPs or person ids.
 */
import crypto from "node:crypto";
import { registerMigration } from "../core";
import { SurveyBudgetStore } from "../../data/repos/surveyBudget";
import { sdb, surveyTx } from "./db";

registerMigration("survey-results-001-budget", `
CREATE TABLE IF NOT EXISTS survey_query_budget (
  day TEXT NOT NULL, survey_id TEXT NOT NULL, bucket TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, survey_id, bucket)
);
`, "survey");

export interface BudgetLimits { perCaller: number; global: number }
export const budgetLimits = (env: NodeJS.ProcessEnv = process.env): BudgetLimits => ({
  perCaller: Math.max(1, Number(env.SURVEY_RESULTS_PER_CALLER_DAY) || 120),
  global: Math.max(1, Number(env.SURVEY_RESULTS_GLOBAL_DAY) || 50_000),
});

export interface BudgetCaller { ip?: string | null; personId?: string | null }
export type BudgetDecision = { ok: true; remaining: number } | { ok: false; scope: "caller" | "global"; retryAfterSec: number };

const day = (now: Date) => now.toISOString().slice(0, 10);
const secsToMidnight = (now: Date) => Math.max(1, Math.ceil((Date.parse(day(now) + "T00:00:00Z") + 86_400_000 - now.getTime()) / 1000));
const hash = (kind: string, v: string, d: string) => `${kind}:` + crypto.createHash("sha256").update(`${kind}|${d}|${v}`).digest("hex").slice(0, 24);

class Spent extends Error { constructor(public scope: "caller" | "global") { super("budget_spent"); } }

/** Count one query for (survey, caller); refuses (without counting) when a budget is spent. */
export async function consumeBudget(surveyId: string, caller: BudgetCaller, now: Date = new Date(), limits: BudgetLimits = budgetLimits()): Promise<BudgetDecision> {
  const d = day(now);
  const callers: string[] = [];
  if (caller.ip) callers.push(hash("ip", caller.ip, d));
  if (caller.personId) callers.push(hash("person", caller.personId, d));
  let highest: number;
  try {
    highest = await surveyTx(async (tx) => {
      const store = new SurveyBudgetStore(tx);
      // always global first, then the caller's buckets; a refusal rolls back the counts already taken
      if ((await store.take(d, surveyId, "global", limits.global)) === null) throw new Spent("global");
      let max = 0;
      for (const b of callers) {
        const n = await store.take(d, surveyId, b, limits.perCaller);
        if (n === null) throw new Spent("caller");
        max = Math.max(max, n);
      }
      return max;
    });
  } catch (e) {
    if (e instanceof Spent) return { ok: false, scope: e.scope, retryAfterSec: secsToMidnight(now) };
    throw e;
  }
  // housekeeping, outside the transaction; a failure here is retried by the next query
  await new SurveyBudgetStore(sdb()).dropBefore(day(new Date(now.getTime() - 3 * 86_400_000))).catch(() => 0);
  return { ok: true, remaining: Math.max(0, limits.perCaller - Math.max(highest, 1)) };
}
