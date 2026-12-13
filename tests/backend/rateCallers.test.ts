import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { afterEach, describe, expect, it } from "vitest";
import { parseMysqlUrl, type Db } from "../../server/data";
import { clearSwitchedStores, useStoreDb } from "../../server/civic/core/switchedStores";
import { rateAllowAsync, smsBudgetAllow } from "../../server/civic/identity/service";
import { BrevoMailProvider } from "../../server/civic/providers/mailbrevo";
import { openSharedDb, type SharedConfig } from "../../server/shared/db";
import { DbRateStore, MemoryRateStore, resilientRateStore, setRateStoreForTests, type RateStore } from "../../server/shared/rateStore";
import { mysqlIdentity } from "./identityTestDb";

/** The callers of the rate limits and counters when several servers run (S-264), on SQLite and, with MYSQL_TEST_URL, MySQL 8.4. */
const URL_ = process.env.MYSQL_TEST_URL;
const MIN = 60_000;

afterEach(() => { clearSwitchedStores(); setRateStoreForTests(null); });

describe("OTP, login and second-factor limits stay in the identity store @E2E-435", { timeout: 90_000 }, () => {
  it("refuse the request when that store cannot answer: no per-server fallback, whatever CIVIC_RATE_STORE says", async () => {
    const down = () => Promise.reject(new Error("identity store down"));
    useStoreDb("identity", { dialect: "mysql", get: down, all: down, run: down, exec: down, upsert: down, tx: down, forUpdate: (s: string) => s, close: async () => undefined } as unknown as Db);
    setRateStoreForTests(new MemoryRateStore()); // a counter store that would happily say yes
    for (const key of ["otp:phone:x", "login:src:x", "mfa:x"]) await expect(rateAllowAsync(key, 3, 10 * MIN)).rejects.toThrow(/identity store down/);
    await expect(smsBudgetAllow()).rejects.toThrow(/identity store down/);
  });

  it.skipIf(!URL_)("are one limit for two servers on the identity store in MySQL", async () => {
    const one = await mysqlIdentity(URL_!, "pp_s264_id_");
    const name = (await one.db.get<{ n: string }>("SELECT DATABASE() AS n"))!.n;
    const { MysqlDb } = await import("../../server/data");
    const two = new MysqlDb({ ...parseMysqlUrl(URL_!, name), poolSize: 4 });
    try {
      const now = 1_800_000_000_000;
      // each call reads the store switched in at that moment, so this alternates between the two servers' own pools
      const calls = Array.from({ length: 20 }, (_, i) => { useStoreDb("identity", i % 2 ? one.db : two); return rateAllowAsync("otp:phone:+919000000001", 3, 10 * MIN, now + i); });
      expect((await Promise.all(calls)).filter(Boolean)).toHaveLength(3);
    } finally { clearSwitchedStores(); await two.close(); await one.done(); }
  });
});

const mailer = (sent: string[], o: { limit: number; now: () => number; status?: () => number }) => new BrevoMailProvider({
  apiKey: "k", senderEmail: "noreply@example.test", dailyLimit: o.limit, now: o.now,
  fetchImpl: async (_u, i) => { sent.push(String(i.body)); return { status: o.status?.() ?? 201, text: async () => "" }; },
});
const msg = (n: number | string) => ({ to: "someone@example.test", subject: "s", text: "t", idempotencyKey: `m${n}` });

type Cluster = { open: () => Promise<Db>; done: () => Promise<void> };
function suite(label: string, make: () => Promise<Cluster>): void {
  describe(`Brevo daily cap shared between servers on ${label} @E2E-435`, { timeout: 90_000 }, () => {
    it("two servers send no more than one day's limit between them, a failed send gives its slot back, and a new day starts again", async () => {
      const c = await make();
      const db = await c.open();
      try {
        setRateStoreForTests(resilientRateStore(new DbRateStore(async () => db), new MemoryRateStore(), 20_000));
        const sent: string[] = [];
        let now = Date.UTC(2026, 11, 13, 23, 0, 0), status = 201;
        const o = { limit: 4, now: () => now, status: () => status };
        const a = mailer(sent, o), b = mailer(sent, o);
        status = 500;
        await expect(a.send(msg("fail"))).rejects.toMatchObject({ kind: "http", status: 500 });
        expect(await b.capacityRemaining()).toBe(4);
        status = 201; sent.length = 0;
        const res = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).send(msg(i))));
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(4);
        for (const r of res) if (r.status === "rejected") expect(r.reason).toMatchObject({ kind: "http", status: 429, message: "mail daily limit reached" });
        expect(sent).toHaveLength(4);
        expect([await a.capacityRemaining(), await b.capacityRemaining()]).toEqual([0, 0]);
        const fresh = mailer(sent, o); // a restarted server does not get a new allowance
        expect(await fresh.capacityRemaining()).toBe(0);
        await expect(fresh.send(msg("again"))).rejects.toMatchObject({ status: 429 });
        now = Date.UTC(2026, 11, 14, 0, 0, 1);
        expect(await a.capacityRemaining()).toBe(4);
        await a.send(msg("next-day"));
        expect(await b.capacityRemaining()).toBe(3);
      } finally { await db.close(); await c.done(); }
    });

    it("release gives back one hit only, also when two share a millisecond", async () => {
      const c = await make();
      const db = await c.open();
      try {
        for (const s of [new DbRateStore(async () => db), new MemoryRateStore()] as RateStore[]) {
          const t = 1_900_000_000_000, key = "rel-" + s.kind;
          await s.hit("r", key, 5, MIN, t); await s.hit("r", key, 5, MIN, t); await s.hit("r", key, 5, MIN, t + 1);
          await s.release("r", key, t);
          expect(await s.peek("r", key, MIN, t + 2)).toBe(2);
          await s.release("r", key, t + 5); // no such hit
          await s.release("r", "unknown", t);
          expect(await s.peek("r", key, MIN, t + 2)).toBe(2);
        }
      } finally { await db.close(); await c.done(); }
    });
  });
}

suite("a SQLite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratecallers-"));
  const cfg: SharedConfig = { engine: "sqlite", file: path.join(dir, "shared.db") };
  return { open: () => openSharedDb(cfg), done: async () => fs.rmSync(dir, { recursive: true, force: true }) };
});
if (URL_) suite("mysql", async () => {
  const name = "pp_s264_rc_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(URL_);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const url = new globalThis.URL(URL_); url.pathname = "/" + name;
  return { open: () => openSharedDb({ engine: "mysql", url: url.toString() }), done: async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); } };
});

describe("Brevo daily cap when the shared store is unusable or not configured @E2E-435", () => {
  it("keeps this server's own cap when the store is down", async () => {
    const down = () => Promise.reject(new Error("down"));
    setRateStoreForTests(resilientRateStore({ kind: "mysql", hit: down, peek: down, release: down, reset: down, sweep: down }, new MemoryRateStore(), 50));
    const sent: string[] = [];
    const p = mailer(sent, { limit: 2, now: () => Date.UTC(2026, 11, 13, 10) });
    const res = await Promise.allSettled([p.send(msg(1)), p.send(msg(2)), p.send(msg(3))]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    await expect(p.send(msg(4))).rejects.toMatchObject({ status: 429 });
    expect(sent).toHaveLength(2);
    expect(await p.capacityRemaining()).toBe(0);
  });
  it("answers capacity at once, not as a promise, on the default in-process store", () => {
    setRateStoreForTests(new MemoryRateStore());
    expect(mailer([], { limit: 3, now: () => 0 }).capacityRemaining()).toBe(3);
  });
});
