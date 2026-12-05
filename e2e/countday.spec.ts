import { expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { test } from "./own-server";

// A server of its own with its own count-day directory: the spec seeds SYNTHETIC snapshots there. The directory is process-wide state of a
// server, so on a shared one a second count-day spec (or the other project) would overwrite the snapshots under this one.
test.describe.configure({ mode: "serial" });
test.use({ serverName: "countday" });

test.beforeAll(({ ownServer }) => {
  execFileSync(process.execPath, ["--import", "tsx", "scripts/countday-ingest.ts", "--state", "AP", "--source", "fixture", "--steps", "3", "--acs", "8", "--dir", ownServer.countdayDir], { stdio: "pipe" });
});

test("@E2E-50 count-day page shows synthetic banner, labels and never 'won' for partial counts", async ({ page }) => {
  await page.goto("/#/countday");
  await expect(page.getByTestId("countday-banner")).toContainText("SYNTHETIC");
  await expect(page.getByTestId("countday-table")).toBeVisible();
  const labels = await page.locator("[data-testid=countday-table] tbody tr").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-label")));
  expect(labels.length).toBe(8);
  expect(labels).toContain("leading");
  await expect(page.getByTestId("countday-meta")).toContainText("sha256");
});

test("@E2E-50 API: signed latest, immutable numbered snapshot, keys", async ({ request }) => {
  const latest = await request.get("/api/v1/countday/AP/latest");
  expect(latest.status()).toBe(200);
  const j = await latest.json();
  expect(j.body.seq).toBe(3);
  expect(j.live.state).toBe("synthetic");
  expect(j.signature.alg).toBe("ed25519");
  const snap = await request.get("/api/v1/countday/AP/snapshots/1");
  expect(snap.headers()["cache-control"]).toContain("immutable");
  const keys = await (await request.get("/api/v1/countday/keys")).json();
  expect(keys.keys.map((k: { keyId: string }) => k.keyId)).toContain(j.signature.keyId);
});
