import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { parseMysqlUrl, type Db } from "../../server/data";
import { openSharedDb, type SharedConfig } from "../../server/shared/db";
import { DbRateStore, MemoryRateStore, rateStoreFallbacks, rateStoreFor, rateStoreKind, resilientRateStore, type RateStore } from "../../server/shared/rateStore";

/** The shared counter store (S-264): the in-process default, the shared-table store on SQLite and, with MYSQL_TEST_URL, MySQL 8.4, and the env switch. */
const MIN = 60_000;

/** What a sliding window must do, on any store: the same edge as the identity store's rate_events limiter (a hit counts while ts >= now - window). */
async function slidingChecks(s: RateStore, tag: string): Promise<void> {
  const t0 = 1_900_000_000_000, W = 10_000, k = `${tag}-a`;
  const hit = (key: string, at: number, limit = 3) => s.hit("slide", key, limit, W, t0 + at);
  expect([await hit(k, 0), await hit(k, 4000), await hit(k, 8000)].map((r) => r.allowed)).toEqual([true, true, true]);
  const no = await hit(k, 9000);
  expect(no.allowed).toBe(false);
  expect(no.count).toBe(3);
  expect(no.resetAtMs).toBe(t0 + W + 1); // the oldest hit (t0) leaves the window just after t0 + W
  expect(no.retryAfterSeconds).toBe(2);
  expect((await hit(k, W)).allowed).toBe(false); // exactly W after the oldest hit it still counts
  expect(await s.peek("slide", k, W, t0 + 9000)).toBe(3); // refusals are not counted
  const freed = await hit(k, W + 1);
  expect(freed).toMatchObject({ allowed: true, count: 3 }); // t0 left; 4000, 8000 and this one are counted
  expect((await hit(k, W + 2)).allowed).toBe(false);
  // no burst at a window edge: one early hit used to anchor a window that then restarted all at once
  const b = `${tag}-b`;
  expect([await hit(b, 0), await hit(b, 9000), await hit(b, 9001)].map((r) => r.allowed)).toEqual([true, true, true]);
  expect([await hit(b, W + 1), await hit(b, W + 2), await hit(b, W + 3)].map((r) => r.allowed)).toEqual([true, false, false]);
  // the count follows the window as it moves, and limit 0 refuses everything
  expect(await s.peek("slide", b, W, t0 + W + 3)).toBe(3);
  expect(await s.peek("slide", b, W, t0 + 9001 + W + 1)).toBe(1);
  expect(await s.peek("slide", b, W, t0 + 100 * W)).toBe(0);
  expect((await hit(`${tag}-c`, 0, 0)).allowed).toBe(false);
}
// A SQLite file is opened once per test and shared by both logical servers: two connections of ONE process contend by blocking its only thread.
// MySQL gives each logical server its own pool (the real shape of two servers).
type Cluster = { open: () => Promise<Db>; done: () => Promise<void> };

function suite(label: string, make: () => Promise<Cluster>): void {
  describe(`rate counter store on ${label} @E2E-435`, { timeout: 90_000 }, () => {
    it("two logical servers hitting one key concurrently never exceed the limit, and a new window starts after the old one ends", async () => {
      const c = await make();
      const dbs: Db[] = [];
      try {
        const server = async () => { const db = await c.open(); dbs.push(db); return new DbRateStore(async () => db); };
        const a = await server(), b = await server();
        const t0 = 1_800_000_000_000;
        const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).hit("login", "k1", 7, 10 * MIN, t0 + i)));
        expect(results.filter((r) => r.allowed)).toHaveLength(7);
        const refused = results.find((r) => !r.allowed)!;
        expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(await a.peek("login", "k1", 10 * MIN, t0 + 50)).toBe(7);
        // another key is another counter
        expect((await b.hit("login", "k2", 7, 10 * MIN, t0)).allowed).toBe(true);
        // the window passes: the count starts again, for both servers together
        const later = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).hit("login", "k1", 7, 10 * MIN, t0 + 10 * MIN + 100 + i)));
        expect(later.filter((r) => r.allowed)).toHaveLength(7);
      } finally { for (const d of new Set(dbs)) await d.close(); await c.done(); }
    });
    it("the window slides: no burst at a window edge, same edge as rate_events, and two servers see one log", async () => {
      const c = await make();
      const db = await c.open();
      try {
        await slidingChecks(new DbRateStore(async () => db), "db");
        // a second server object over the same tables sees the same hits
        const other = new DbRateStore(async () => db);
        expect(await other.peek("slide", "db-b", 10_000, 1_900_000_000_000 + 10_003)).toBe(3);
      } finally { await db.close(); await c.done(); }
    });
    it("concurrent hits across a sliding edge never exceed the limit inside any window", async () => {
      const c = await make();
      const db = await c.open();
      try {
        const a = new DbRateStore(async () => db), b = new DbRateStore(async () => db);
        const t0 = 1_900_000_000_000, W = 5_000, allowedAt: number[] = [];
        // in groups that overlap by less than one window, which is what the store guarantees; within a group the order at the lock is arbitrary
        for (let g = 0; g < 3; g++) {
          await Promise.all(Array.from({ length: 20 }, (_, i) => { const n = g * 20 + i, at = t0 + n * 200; return (n % 2 ? a : b).hit("edge", "k", 5, W, at).then((r) => { if (r.allowed) allowedAt.push(at); }); }));
        }
        allowedAt.sort((x, y) => x - y);
        for (const x of allowedAt) expect(allowedAt.filter((y) => y >= x && y <= x + W).length).toBeLessThanOrEqual(5);
        expect(allowedAt.length).toBeGreaterThan(5); // the window really did slide: more than one window's worth got through over 12 s
      } finally { await db.close(); await c.done(); }
    });
    it("a request that reaches the store after a later one still counts its own window", async () => {
      const c = await make();
      const db = await c.open();
      try {
        const s = new DbRateStore(async () => db);
        const t0 = 1_950_000_000_000, W = 5_000;
        for (let i = 1; i <= 5; i++) expect((await s.hit("late", "k", 5, W, t0 + i * 100)).allowed).toBe(true);
        expect((await s.hit("late", "k", 5, W, t0 + W + 600)).allowed).toBe(true); // the first five have left this one's window
        expect((await s.hit("late", "k", 5, W, t0 + 600)).allowed).toBe(false); // but not the window of this one, which was delayed
      } finally { await db.close(); await c.done(); }
    });
    it("many keys at once on two servers each stay within their own limit", async () => {
      const c = await make();
      const dbs: Db[] = [];
      try {
        const server = async () => { const db = await c.open(); dbs.push(db); return new DbRateStore(async () => db); };
        const a = await server(), b = await server();
        const t0 = 1_800_000_000_000;
        const jobs: Promise<{ k: string; ok: boolean }>[] = [];
        for (let k = 0; k < 5; k++) for (let i = 0; i < 12; i++) jobs.push((i % 2 ? a : b).hit("s", `key${k}`, 4, MIN, t0).then((r) => ({ k: `key${k}`, ok: r.allowed })));
        const out = await Promise.all(jobs);
        for (let k = 0; k < 5; k++) expect(out.filter((o) => o.k === `key${k}` && o.ok)).toHaveLength(4);
      } finally { for (const d of new Set(dbs)) await d.close(); await c.done(); }
    });
    it("sweep removes only counters whose window has ended; reset forgets one key; a refusal is not counted", async () => {
      const c = await make();
      const db = await c.open();
      try {
        const s = new DbRateStore(async () => db);
        const t0 = 1_800_000_000_000;
        await s.hit("x", "old", 1, MIN, t0);
        await s.hit("x", "new", 1, 10 * MIN, t0);
        await s.hit("x", "new", 1, 10 * MIN, t0 + 1); // refused
        expect(await s.peek("x", "new", 10 * MIN, t0 + 2)).toBe(1);
        expect(await s.sweep(t0 + 2 * MIN)).toBe(1);
        expect((await db.all("SELECT key_hash FROM rate_counter")).map((r) => (r as { key_hash: string }).key_hash)).toEqual(["new"]);
        await s.reset("x", "new");
        expect(await s.peek("x", "new", 10 * MIN, t0 + 3)).toBe(0);
        expect((await s.hit("x", "new", 1, MIN, t0 + 3)).allowed).toBe(true);
      } finally { await db.close(); await c.done(); }
    });
  });
}

suite("a SQLite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratectr-"));
  const cfg: SharedConfig = { engine: "sqlite", file: path.join(dir, "shared.db") };
  let one: Promise<Db> | null = null;
  return { open: () => (one ??= openSharedDb(cfg)), done: async () => fs.rmSync(dir, { recursive: true, force: true }) };
});
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) suite("mysql", async () => {
  const name = "pp_dev6_rc_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(URL_);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const url = new globalThis.URL(URL_); url.pathname = "/" + name;
  return { open: () => openSharedDb({ engine: "mysql", url: url.toString() }), done: async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); } };
});

describe("rate counter store, default and switch @E2E-435", () => {
  it("memory is the default: unset, empty and unknown values all select it, and it slides like the table store", async () => {
    expect(rateStoreKind({})).toBe("memory");
    expect(rateStoreKind({ CIVIC_RATE_STORE: "" })).toBe("memory");
    expect(rateStoreKind({ CIVIC_RATE_STORE: "bogus" })).toBe("memory");
    expect(rateStoreKind({ CIVIC_RATE_STORE: "MySQL" })).toBe("mysql");
    expect(rateStoreFor({}).kind).toBe("memory");
    expect(rateStoreFor({ CIVIC_RATE_STORE: "mysql" }).kind).toBe("memory"); // no shared store configured: stays in this process
    expect(rateStoreFor({ CIVIC_RATE_STORE: "redis" }).kind).toBe("memory"); // reserved seam: not built, behaviour unchanged
    const m = new MemoryRateStore(), t0 = 5_000_000;
    const r = [await m.hit("s", "k", 2, MIN, t0), await m.hit("s", "k", 2, MIN, t0 + 1), await m.hit("s", "k", 2, MIN, t0 + 2)];
    expect(r.map((x) => x.allowed)).toEqual([true, true, false]);
    expect(r[2].retryAfterSeconds).toBe(60);
    expect((await m.hit("s", "k", 2, MIN, t0 + MIN)).allowed).toBe(false); // the first hit still counts exactly one window later
    expect((await m.hit("s", "k", 2, MIN, t0 + MIN + 1)).allowed).toBe(true); // and has left one millisecond after
    expect(await m.sweep(t0 + 3 * MIN)).toBe(1);
    await slidingChecks(new MemoryRateStore(), "mem");
  });
  it("with a shared store configured the switch builds the table store", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratectr-env-"));
    const { closeSharedDb } = await import("../../server/shared/db");
    try {
      const env = { CIVIC_RATE_STORE: "mysql", CIVIC_SHARED_DB: path.join(dir, "s.db") } as NodeJS.ProcessEnv;
      const a = rateStoreFor(env), b = rateStoreFor(env);
      expect(a.kind).toBe("mysql");
      const out = await Promise.all([a, b, a, b, a, b].map((s) => s.hit("e", "k", 4, MIN, 9_000_000)));
      expect(out.filter((x) => x.allowed)).toHaveLength(4);
    } finally { await closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("a shared store that is down or too slow falls back to this server's own counters", async () => {
    const down = { kind: "mysql" as const, hit: () => Promise.reject(new Error("down")), peek: () => Promise.reject(new Error("down")), release: () => Promise.reject(new Error("down")), reset: () => Promise.reject(new Error("down")), sweep: () => Promise.reject(new Error("down")) };
    const before = rateStoreFallbacks();
    const s = resilientRateStore(down, new MemoryRateStore(), 50);
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await s.hit("s", "k", 2, MIN, 1_000)).allowed);
    expect(res).toEqual([true, true, false, false]);
    expect(rateStoreFallbacks() - before).toBeGreaterThanOrEqual(4);
    const slow = resilientRateStore({ ...down, hit: () => new Promise(() => undefined) }, new MemoryRateStore(), 30);
    expect((await slow.hit("s", "k", 1, MIN, 1_000)).allowed).toBe(true);
  });
});
