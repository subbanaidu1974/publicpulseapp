import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { rateAllowAsync, rateCountAsync, rateResetAsync } from "../../server/civic/identity/service";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { closeSharedDb } from "../../server/shared/db";
import { setRateStoreForTests } from "../../server/shared/rateStore";

/** The identity limiter's callers (S-264): the same limit decides the same way in rate_events (default) and, when switched on, in the shared sliding-window store. */
const KEEP = { ...process.env };
let dir = "";
beforeEach(() => { resetDbForTests(); migrate(); setRateStoreForTests(null); dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratecall-")); });
afterEach(async () => {
  for (const k of Object.keys(process.env)) if (!(k in KEEP)) delete process.env[k];
  Object.assign(process.env, KEEP);
  setRateStoreForTests(null); await closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true });
});
const T0 = 1_900_000_000_000, MIN = 60_000;
const count = async (table: string): Promise<number> => Number((await identityDb().get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`))!.c);

async function behaviour(): Promise<void> {
  const r1 = [await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0), await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0 + 1000), await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0 + 2000)];
  expect(r1).toEqual([true, true, true]);
  expect(await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0 + 3000)).toBe(false);
  expect(await rateCountAsync("login:ip:1.2.3.4", 10 * MIN, T0 + 3000)).toBe(3); // a refusal is not counted
  expect(await rateAllowAsync("login:ip:5.6.7.8", 3, 10 * MIN, T0 + 3000)).toBe(true); // another key
  expect(await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0 + 10 * MIN)).toBe(false); // the first hit still counts exactly a window later
  expect(await rateAllowAsync("login:ip:1.2.3.4", 3, 10 * MIN, T0 + 10 * MIN + 1)).toBe(true); // and has left one ms after
  await rateResetAsync("login:ip:1.2.3.4");
  expect(await rateCountAsync("login:ip:1.2.3.4", 10 * MIN, T0 + 10 * MIN + 2)).toBe(0);
  // recording-only use (daily quotas): an unlimited allow then a count
  await rateAllowAsync("media:p1", Number.MAX_SAFE_INTEGER, 24 * 60 * MIN, T0);
  await rateAllowAsync("media:p1", Number.MAX_SAFE_INTEGER, 24 * 60 * MIN, T0 + 5);
  expect(await rateCountAsync("media:p1", 24 * 60 * MIN, T0 + 10)).toBe(2);
}

describe("identity rate callers and the shared counter store @E2E-435", () => {
  it("by default every event is kept in the identity store's rate_events and the shared store is not touched", async () => {
    delete process.env.CIVIC_RATE_STORE;
    process.env.CIVIC_SHARED_DB = path.join(dir, "shared.db");
    await behaviour();
    expect(await count("rate_events")).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, "shared.db"))).toBe(false);
  });
  it("with CIVIC_RATE_STORE=mysql and a shared store the same decisions come from the shared store, and rate_events stays empty", async () => {
    process.env.CIVIC_RATE_STORE = "mysql";
    process.env.CIVIC_SHARED_DB = path.join(dir, "shared.db");
    await behaviour();
    expect(await count("rate_events")).toBe(0);
  });
  it("with the switch on but no shared store configured the limiter stays in rate_events", async () => {
    process.env.CIVIC_RATE_STORE = "mysql";
    delete process.env.CIVIC_SHARED_DB; delete process.env.CIVIC_SHARED_DB_URL;
    await behaviour();
    expect(await count("rate_events")).toBeGreaterThan(0);
  });
  it("the per-person PIN ceiling stays in rate_events beside the lockout even when the switch is on", async () => {
    process.env.CIVIC_RATE_STORE = "mysql";
    process.env.CIVIC_SHARED_DB = path.join(dir, "shared.db");
    await rateAllowAsync("pin:person:p9", 5, 15 * MIN, T0);
    expect(await count("rate_events")).toBe(1);
    expect(await rateCountAsync("pin:person:p9", 15 * MIN, T0 + 1)).toBe(1);
  });
});
