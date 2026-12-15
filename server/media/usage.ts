/**
 * What the media store holds and what it would cost (S-261, docs/backend/MEDIA_STORAGE.md section 8). Stored bytes and object counts are measured.
 * Prices, expected egress and budgets are INPUTS the owner supplies in the environment; none has a default, and anything that depends on a missing
 * input is shown as "not set" rather than guessed. 1 GB here is 1024^3 bytes.
 */
import { auditAsync } from "../civic/core";
import { registerJob } from "../civic/jobs";
import { contentDb } from "./db";
import { capFor, PURPOSES, RULES } from "./purposes";
import { hasContent } from "./purge";
import { MediaRepo } from "./repo";

export const NOT_SET = "not set";
const GB = 1024 ** 3;
const DAY = 86_400_000;

const input = (name: string): number | null => {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
};
export const alertPercent = (): number => { const v = input("MEDIA_BUDGET_ALERT_PERCENT"); return v !== null && v >= 1 && v <= 100 ? v : 80; };

export interface PurposeUsage { purpose: string; visibility: string; cap_bytes: number; cap_is_proposal: boolean; ready_objects: number; ready_bytes: number; waiting_objects: number; deleted_objects: number; deleted_bytes: number }
export interface UsageAlert { kind: "storage_budget" | "monthly_budget"; level: "warning" | "over"; message: string }
export interface UsageReport {
  generated_at: string;
  totals: { ready_objects: number; ready_bytes: number; private_bytes: number; public_bytes: number; variant_bytes: number; deleted_bytes_awaiting_purge: number };
  by_purpose: PurposeUsage[];
  inputs: { currency: string | typeof NOT_SET; storage_price_per_gb_month: number | typeof NOT_SET; egress_price_per_gb: number | typeof NOT_SET; egress_gb_per_month: number | typeof NOT_SET; monthly_budget: number | typeof NOT_SET; storage_budget_gb: number | typeof NOT_SET; alert_percent: number };
  cost: { storage_per_month: number | typeof NOT_SET; egress_per_month: number | typeof NOT_SET; total_per_month: number | typeof NOT_SET; partial: boolean; /** "prices not set" while no price has been given; a short note when only some have; "" when both are. */ note: string };
  alerts: UsageAlert[];
}

const money = (n: number): number => Math.round(n * 100) / 100;
const or = <T,>(v: T | null): T | typeof NOT_SET => (v === null ? NOT_SET : v);

export async function usageReport(now: Date = new Date(), repo?: MediaRepo): Promise<UsageReport> {
  const r = repo ?? new MediaRepo(await contentDb());
  const rows = await r.usage();
  const by_purpose: PurposeUsage[] = PURPOSES.map((p) => {
    const of = (state: string) => rows.find((x) => x.purpose === p && x.state === state);
    return {
      purpose: p, visibility: RULES[p].visibility, cap_bytes: capFor(p), cap_is_proposal: RULES[p].proposal,
      ready_objects: of("ready")?.objects ?? 0, ready_bytes: of("ready")?.bytes ?? 0,
      waiting_objects: (of("pending")?.objects ?? 0) + (of("scanning")?.objects ?? 0), deleted_objects: of("deleted")?.objects ?? 0, deleted_bytes: of("deleted")?.bytes ?? 0,
    };
  });
  const sum = (f: (p: PurposeUsage) => number, only?: string) => by_purpose.filter((p) => !only || p.visibility === only).reduce((a, p) => a + f(p), 0);
  const variant_bytes = await r.variantBytes();
  const totals = {
    ready_objects: sum((p) => p.ready_objects), ready_bytes: sum((p) => p.ready_bytes), private_bytes: sum((p) => p.ready_bytes, "private"), public_bytes: sum((p) => p.ready_bytes, "public"),
    variant_bytes, deleted_bytes_awaiting_purge: sum((p) => p.deleted_bytes),
  };
  const storedGb = (totals.ready_bytes + totals.variant_bytes + totals.deleted_bytes_awaiting_purge) / GB;

  const storagePrice = input("MEDIA_PRICE_STORAGE_PER_GB_MONTH"), egressPrice = input("MEDIA_PRICE_EGRESS_PER_GB"), egressGb = input("MEDIA_EGRESS_GB_PER_MONTH");
  const monthly = input("MEDIA_MONTHLY_BUDGET"), storageBudget = input("MEDIA_STORAGE_BUDGET_GB");
  const storageCost = storagePrice === null ? null : money(storedGb * storagePrice);
  const egressCost = egressPrice === null || egressGb === null ? null : money(egressGb * egressPrice);
  const known = [storageCost, egressCost].filter((x): x is number => x !== null);
  const total = known.length ? money(known.reduce((a, b) => a + b, 0)) : null;

  const alerts: UsageAlert[] = [];
  const pct = alertPercent();
  const judge = (kind: UsageAlert["kind"], used: number, limit: number | null, what: string): void => {
    if (limit === null || limit <= 0) return;
    if (used >= limit) alerts.push({ kind, level: "over", message: `${what} is ${money(used)} of ${limit}: over the budget` });
    else if (used >= (limit * pct) / 100) alerts.push({ kind, level: "warning", message: `${what} is ${money(used)} of ${limit}: past ${pct}% of the budget` });
  };
  judge("storage_budget", storedGb, storageBudget, "stored data (GB)");
  if (total !== null) judge("monthly_budget", total, monthly, "estimated monthly cost");

  return {
    generated_at: now.toISOString(), totals, by_purpose,
    inputs: { currency: (process.env.MEDIA_PRICE_CURRENCY ?? "").trim() || NOT_SET, storage_price_per_gb_month: or(storagePrice), egress_price_per_gb: or(egressPrice), egress_gb_per_month: or(egressGb), monthly_budget: or(monthly), storage_budget_gb: or(storageBudget), alert_percent: pct },
    cost: { storage_per_month: or(storageCost), egress_per_month: or(egressCost), total_per_month: or(total), partial: total !== null && known.length < 2, note: total === null ? "prices not set" : known.length < 2 ? "prices partly set: the total leaves out what is not set" : "" },
    alerts,
  };
}

/** A daily check that writes an audit entry (kinds and levels only) when a budget threshold is crossed. Creates nothing when uploads are off and no content exists. */
registerJob({
  name: "mediaUsageAlert", intervalMs: DAY,
  run: async (now) => {
    if (!hasContent()) return { skipped: true };
    const u = await usageReport(now);
    if (u.alerts.length) await auditAsync("system", "media.budget_alert", "media_object", { alerts: u.alerts.map((a) => `${a.kind}:${a.level}`), ready_bytes: u.totals.ready_bytes });
    return { alerts: u.alerts.length };
  },
});
