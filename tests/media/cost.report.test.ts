import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteDb } from "../../server/data";
import { migrateContent } from "../../server/media/db";
import { MediaRepo } from "../../server/media/repo";
import { NOT_SET, usageReport } from "../../server/media/usage";

/** The monthly cost report and the budget alert (S-261). Every price below is a TEST VALUE made up for the test; none is a real price. */
const GB = 1024 ** 3;
const saved = { ...process.env };
const NAMES = ["MEDIA_PRICE_CURRENCY", "MEDIA_PRICE_STORAGE_PER_GB_MONTH", "MEDIA_PRICE_EGRESS_PER_GB", "MEDIA_EGRESS_GB_PER_MONTH", "MEDIA_MONTHLY_BUDGET", "MEDIA_STORAGE_BUDGET_GB", "MEDIA_BUDGET_ALERT_PERCENT"];
let repo: MediaRepo;
beforeEach(async () => {
  for (const n of NAMES) delete process.env[n];
  const db = SqliteDb.open(":memory:");
  await migrateContent(db);
  repo = new MediaRepo(db);
  // 10 GB of invented stored video (a row only: no bytes exist)
  await repo.insert({ id: "m".repeat(32), owner_id: "o", purpose: "video", content_type: "video/mp4", size_bytes: 10 * GB, sha256: "a".repeat(64), owner_item: null, created_at: "2026-12-01T00:00:00.000Z", upload_expires_at: "2026-12-01T00:10:00.000Z" });
  await repo.claimPut("m".repeat(32), "2026-12-01T00:01:00.000Z"); await repo.claimScan("m".repeat(32));
  await repo.ready("m".repeat(32), { object_key: "private/x", stored_bytes: 10 * GB, stored_sha256: "a".repeat(64), completed_at: "2026-12-01T00:02:00.000Z", retention_until: null });
});
afterEach(() => { process.env = { ...saved }; });

/** The example file's lines as an environment: a blank value is left out, as the server treats it. */
function exampleEnv(): { all: string[]; set: Record<string, string> } {
  const lines = fs.readFileSync(path.resolve("server/media/media-prices.example.env"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l));
  const set: Record<string, string> = {};
  for (const l of lines) { const [k, ...v] = l.split("="); if (v.join("=").trim()) set[k] = v.join("=").trim(); }
  return { all: lines.map((l) => l.split("=")[0]), set };
}

describe("blank prices say so (S-261) @E2E-548", () => {
  it("the example price file names every price and budget setting, and every one is blank", () => {
    const e = exampleEnv();
    expect(e.all.sort()).toEqual([...NAMES].sort());
    expect(e.set).toEqual({}); // no price is invented in the example
  });
  it("with the example file loaded (all blank) the report says prices not set, shows no cost and raises no alert", async () => {
    Object.assign(process.env, exampleEnv().set);
    for (const n of NAMES) process.env[n] = ""; // present and blank, as a copied example file leaves them
    const u = await usageReport(new Date("2026-12-15T00:00:00Z"), repo);
    expect(u.totals.ready_bytes).toBe(10 * GB); // what is stored IS measured
    expect(u.inputs).toEqual({ currency: NOT_SET, storage_price_per_gb_month: NOT_SET, egress_price_per_gb: NOT_SET, egress_gb_per_month: NOT_SET, monthly_budget: NOT_SET, storage_budget_gb: NOT_SET, alert_percent: 80 });
    expect(u.cost).toEqual({ storage_per_month: NOT_SET, egress_per_month: NOT_SET, total_per_month: NOT_SET, partial: false, note: "prices not set" });
    expect(u.alerts).toEqual([]);
  });
  it("a negative or non-numeric price is not a price: still not set", async () => {
    Object.assign(process.env, { MEDIA_PRICE_STORAGE_PER_GB_MONTH: "-3", MEDIA_PRICE_EGRESS_PER_GB: "free", MEDIA_MONTHLY_BUDGET: "NaN" });
    const u = await usageReport(new Date(), repo);
    expect(u.cost.note).toBe("prices not set");
    expect(u.inputs.monthly_budget).toBe(NOT_SET);
  });
});

describe("TEST VALUES give a cost and a budget warning (S-261) @E2E-549", () => {
  it("TEST VALUES: 10 GB at 2 per GB-month and 6 GB out at 1 per GB cost 26 a month; a budget of 28 warns at 80%, 26 or less is over", async () => {
    Object.assign(process.env, { MEDIA_PRICE_CURRENCY: "TEST-CURRENCY", MEDIA_PRICE_STORAGE_PER_GB_MONTH: "2", MEDIA_PRICE_EGRESS_PER_GB: "1", MEDIA_EGRESS_GB_PER_MONTH: "6", MEDIA_MONTHLY_BUDGET: "28" });
    let u = await usageReport(new Date(), repo);
    expect(u.cost).toEqual({ storage_per_month: 20, egress_per_month: 6, total_per_month: 26, partial: false, note: "" });
    expect(u.alerts).toEqual([{ kind: "monthly_budget", level: "warning", message: "estimated monthly cost is 26 of 28: past 80% of the budget" }]);
    process.env.MEDIA_MONTHLY_BUDGET = "26";
    u = await usageReport(new Date(), repo);
    expect(u.alerts.map((a) => [a.kind, a.level])).toEqual([["monthly_budget", "over"]]);
    process.env.MEDIA_MONTHLY_BUDGET = "100";
    expect((await usageReport(new Date(), repo)).alerts).toEqual([]); // 26 is under 80% of 100
  });
  it("TEST VALUES: a storage budget of 11 GB warns for 10 GB stored, and the alert percent can be moved", async () => {
    process.env.MEDIA_STORAGE_BUDGET_GB = "11";
    expect((await usageReport(new Date(), repo)).alerts.map((a) => [a.kind, a.level])).toEqual([["storage_budget", "warning"]]);
    process.env.MEDIA_BUDGET_ALERT_PERCENT = "95";
    expect((await usageReport(new Date(), repo)).alerts).toEqual([]); // 10 of 11 is 91%, under 95%
  });
});
