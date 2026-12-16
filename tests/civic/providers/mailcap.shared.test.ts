import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { migrate, resetDbForTests } from "../../../server/civic/core";
import { identityRouter } from "../../../server/civic/identity/routes";
import type { Db } from "../../../server/data";
import { BrevoMailProvider, type BrevoMailConfig } from "../../../server/civic/providers/mailbrevo";
import { setMailProvider } from "../../../server/civic/providers/mail";
import { ProviderError, setProviderLogger, type FetchLike } from "../../../server/civic/providers/util";
import { DbRateStore, MemoryRateStore, rateStoreFallbacks, resilientRateStore, setRateStoreForTests, type RateStore } from "../../../server/shared/rateStore";
import { openSharedDb } from "../../../server/shared/db";

/**
 * S-304: the daily mail cap (Brevo free plan) holds across a restart and across servers through the shared rate store (S-264), and this
 * server's own counter decides when the shared store cannot answer. Brevo is a stub fetch; the shared store is a throw-away SQLite file,
 * which is what the pilot uses (L12). Nothing is sent anywhere.
 */
const DAY = Date.UTC(2026, 11, 15, 10, 0, 0);
let dir: string;
let file: string;
let db: Db;
let sentBodies: string[];
let logs: string[];
const stub: FetchLike = async (_u, init) => { sentBodies.push(init.body); return { status: 201, text: async () => "{}" }; };
const adapter = (o: Partial<BrevoMailConfig> = {}) => new BrevoMailProvider({ apiKey: "test-key", senderEmail: "noreply@example.test", fetchImpl: stub, dailyLimit: 3, now: () => DAY, ...o });
const msg = (k: string) => ({ to: `person.${k}@example.test`, subject: "Code", text: "code 123456", idempotencyKey: k });
/** One logical server's view of the shared file: its own store object over the one open handle (two connections in one process would block each other). */
const serverStore = (): RateStore => resilientRateStore(new DbRateStore(async () => db), new MemoryRateStore());

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dev3-mailcap-"));
  file = path.join(dir, "shared.db");
  db = await openSharedDb({ engine: "sqlite", file });
});
afterAll(async () => { await db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
beforeEach(async () => {
  sentBodies = []; logs = [];
  setProviderLogger((l) => logs.push(l));
  await db.run("DELETE FROM rate_hit"); await db.run("DELETE FROM rate_counter");
});
afterEach(() => { setRateStoreForTests(null); setProviderLogger(null); setMailProvider(null); });

describe("daily mail cap across restarts and servers (S-304)", () => {
  it("@E2E-552 the cap holds across a restart: a new adapter instance on the same shared file starts with the day's count, not zero", async () => {
    setRateStoreForTests(serverStore());
    const before = adapter();
    for (let i = 0; i < 3; i++) await before.send(msg(`pre${i}`));
    expect(await before.capacityRemaining()).toBe(0);
    // the "restart": a new process has an empty own counter, an empty store object and the same file
    setRateStoreForTests(serverStore());
    const after = adapter();
    expect(await after.capacityRemaining()).toBe(0);
    await expect(after.send(msg("post"))).rejects.toMatchObject({ kind: "http", status: 429 });
    expect(sentBodies).toHaveLength(3); // the refused message never reached the provider
    // with the file alone (no restart) the next UTC day starts again
    const tomorrow = adapter({ now: () => DAY + 86_400_000 });
    expect(await tomorrow.capacityRemaining()).toBe(3);
    await tomorrow.send(msg("next-day"));
    expect(sentBodies).toHaveLength(4);
  });

  it("@E2E-552 without the shared store a restart does forget the count (why the pilot setting exists)", async () => {
    setRateStoreForTests(new MemoryRateStore());
    const before = adapter();
    for (let i = 0; i < 3; i++) await before.send(msg(`m${i}`));
    expect(await before.capacityRemaining()).toBe(0);
    expect(await adapter().capacityRemaining()).toBe(3);
  });

  it("@E2E-553 two servers share one daily cap: together they never send more than the limit, and the other one's slots are seen", async () => {
    const a = serverStore(), b = serverStore();
    const serverA = adapter(), serverB = adapter();
    const sendOn = async (store: RateStore, p: BrevoMailProvider, k: string) => { setRateStoreForTests(store); return p.send(msg(k)); };
    await sendOn(a, serverA, "a1"); await sendOn(b, serverB, "b1"); await sendOn(a, serverA, "a2");
    setRateStoreForTests(b);
    expect(await serverB.capacityRemaining()).toBe(0); // B has sent one itself but sees the two of A
    await expect(sendOn(b, serverB, "b2")).rejects.toMatchObject({ status: 429 });
    await expect(sendOn(a, serverA, "a3")).rejects.toMatchObject({ status: 429 });
    expect(sentBodies).toHaveLength(3);
    // a send that the provider refuses gives its shared slot back, so the other server can use it
    const failing = adapter({ fetchImpl: async () => ({ status: 500, text: async () => "{}" }) });
    await db.run("DELETE FROM rate_hit"); await db.run("DELETE FROM rate_counter");
    const fresh = adapter();
    await sendOn(a, fresh, "a4"); await sendOn(a, fresh, "a5");
    await expect(sendOn(b, failing, "b-fail")).rejects.toBeInstanceOf(ProviderError);
    await sendOn(a, fresh, "a6"); // the failed send did not eat the third slot
    expect(await fresh.capacityRemaining()).toBe(0);
  });

  it("@E2E-554 when the shared store cannot answer, this server's own counter decides (and the fall-back is counted and logged without the address)", async () => {
    const broken = resilientRateStore(new DbRateStore(async () => { throw new Error("shared store down for person.secret@example.test"); }), new MemoryRateStore());
    setRateStoreForTests(broken);
    const p = adapter();
    const fallbacks = rateStoreFallbacks();
    for (let i = 0; i < 3; i++) await p.send(msg(`f${i}`)); // the store is down, the sends still go
    expect(rateStoreFallbacks()).toBeGreaterThan(fallbacks);
    expect(await p.capacityRemaining()).toBe(0);
    await expect(p.send(msg("f-over"))).rejects.toMatchObject({ kind: "http", status: 429 }); // own count: 3 of 3
    expect(sentBodies).toHaveLength(3);
    expect(logs.join("\n")).not.toContain("person.secret");
  });

  it("@E2E-554 a slow shared store (past its deadline) is treated like a down one", async () => {
    const slow: RateStore = { ...new MemoryRateStore(), kind: "mysql", hit: () => new Promise(() => undefined), peek: () => new Promise(() => undefined), release: () => new Promise(() => undefined), reset: async () => undefined, sweep: async () => 0 };
    setRateStoreForTests(resilientRateStore(slow, new MemoryRateStore(), 50));
    const p = adapter({ dailyLimit: 1 });
    await p.send(msg("s1"));
    await expect(p.send(msg("s2"))).rejects.toMatchObject({ status: 429 });
  });
});

describe("a refused send reaches the resident as 'try again later' (S-304)", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use("/api/v1/civic/identity", identityRouter);
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/civic/identity`;
  });
  afterAll(() => { server.close(); });
  beforeEach(() => { process.env.CIVIC_EXPOSE_DEV_OTP = "1"; resetDbForTests(); migrate(); });
  const request = async (email: string) => {
    const r = await fetch(`${base}/signup/email/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };

  it("@E2E-555 with the shared day count spent by another server, sign-up by email answers 429 with the degraded notice, stores no code and sends nothing", async () => {
    const realNow = Date.now();
    setRateStoreForTests(serverStore());
    const other = adapter({ now: () => realNow }); // another server spends the day's three
    for (let i = 0; i < 3; i++) await other.send(msg(`o${i}`));
    sentBodies.length = 0;
    setRateStoreForTests(serverStore()); // this server, just restarted
    setMailProvider(adapter({ now: () => realNow }));
    const no = await request("resident.one@example.test");
    expect(no.status).toBe(429);
    expect(String(no.json.error)).toMatch(/try again later/);
    expect(no.json.degraded).toBe(true);
    expect(String(no.json.notice_en)).toMatch(/try again soon/i);
    expect(no.json.dev_otp).toBeUndefined();
    expect(sentBodies).toHaveLength(0);
  });
});
