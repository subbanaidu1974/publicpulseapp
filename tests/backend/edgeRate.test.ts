import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { parseMysqlUrl, type Db } from "../../server/data";
import { rateLimiter } from "../../server/security";
import { openSharedDb, type SharedConfig } from "../../server/shared/db";
import { sharedBuckets, sharedRateFallbacks } from "../../server/shared/rate";

/** The public API limiter across two app instances sharing one store (S-264). SQLite file and, with MYSQL_TEST_URL, MySQL 8.4. */
type Cluster = { open: () => Promise<Db>; done: () => Promise<void> };

async function instance(opts: Parameters<typeof rateLimiter>[0]) {
  const app = express();
  app.use(rateLimiter(opts));
  app.get("/x", (_req, res) => void res.json({ ok: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  return { get: () => fetch(url), close: () => new Promise((r) => server.close(r)) };
}

function suite(label: string, make: () => Promise<Cluster>): void {
  describe(`shared edge limiter on ${label} @E2E-331`, { timeout: 60_000 }, () => {
    it("two instances enforce one combined limit, with the same burst and refill, and store no address", async () => {
      const c = await make();
      const dbs: Db[] = [];
      const clock = { t: 1_000_000 };
      const limiter = async () => {
        const db = await c.open(); dbs.push(db);
        return instance({ burst: 6, perSecond: 1, now: () => clock.t, shared: sharedBuckets({ name: "api", burst: 6, perSecond: 1, db: async () => db, timeoutMs: 20_000 }) });
      };
      const a = await limiter(), b = await limiter();
      try {
        const first = await Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).get()));
        expect(first.filter((r) => r.status === 200)).toHaveLength(6);
        const refused = first.find((r) => r.status === 429)!;
        expect(refused.headers.get("retry-after")).toBe("1");
        expect(await refused.json()).toEqual({ error: "rate_limited", retryAfterSeconds: 1 });
        clock.t += 2000; // two tokens come back, for both instances together
        const later = [await a.get(), await b.get(), await a.get(), await b.get()];
        expect(later.filter((r) => r.status === 200)).toHaveLength(2);
        const rows = await dbs[0].all<{ key_hash: string; scope: string }>("SELECT key_hash, scope FROM edge_bucket");
        expect(rows).toHaveLength(1);
        expect(rows[0].scope).toBe("api");
        expect(rows[0].key_hash).not.toContain("127.0.0.1");
      } finally { await a.close(); await b.close(); for (const d of dbs) await d.close(); await c.done(); }
    });

    it("a flood from one address on three instances stays at one limit, and a refused address is not looked up again at once", async () => {
      const c = await make();
      const dbs: Db[] = [];
      let opens = 0;
      const limiter = async () => {
        const db = await c.open(); dbs.push(db);
        // a frozen clock: no token comes back during the flood
        return instance({ burst: 20, perSecond: 1, now: () => 2_000_000, shared: sharedBuckets({ name: "flood", burst: 20, perSecond: 1, db: async () => { opens++; return db; }, timeoutMs: 20_000 }) });
      };
      const before = sharedRateFallbacks();
      const servers = [await limiter(), await limiter(), await limiter()];
      try {
        const all = await Promise.all(Array.from({ length: 300 }, (_, i) => servers[i % 3].get()));
        expect(all.filter((r) => r.status === 200)).toHaveLength(20);
        expect(all.filter((r) => r.status === 429)).toHaveLength(280);
        expect(sharedRateFallbacks()).toBe(before); // no request was judged by one server alone
        expect(opens).toBeLessThanOrEqual(23); // the 20 admitted and one refusal per server
      } finally { for (const s of servers) await s.close(); for (const d of dbs) await d.close(); await c.done(); }
    });
  });
}

suite("a SQLite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-"));
  const cfg: SharedConfig = { engine: "sqlite", file: path.join(dir, "shared.db") };
  return { open: () => openSharedDb(cfg), done: async () => fs.rmSync(dir, { recursive: true, force: true }) };
});
const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) suite("mysql", async () => {
  const name = "pp_dev2_rl_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(URL_);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const url = new globalThis.URL(URL_); url.pathname = "/" + name;
  return { open: () => openSharedDb({ engine: "mysql", url: url.toString() }), done: async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); } };
});

describe("shared edge limiter without its store @E2E-332", () => {
  it("falls back to each server's own bucket with the same limit, and counts the fallbacks", async () => {
    const before = sharedRateFallbacks();
    const s = await instance({ burst: 3, perSecond: 1 / 600, shared: sharedBuckets({ name: "api", burst: 3, perSecond: 1 / 600, db: () => Promise.reject(new Error("down")) }) });
    try {
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await s.get()).status);
      expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
      expect(sharedRateFallbacks() - before).toBe(3); // refused locally: the store is not asked
    } finally { await s.close(); }
  });
  it("@E2E-353 the submit limiters of the people and photo routes share a store too: off without one, and each named limiter keeps its own tokens across servers", async () => {
    const { sharedLimit } = await import("../../server/security");
    const { closeSharedDb } = await import("../../server/shared/db");
    expect(sharedLimit("people-submit", 3, 1 / 600, {})).toBeUndefined();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-named-"));
    const env = { CIVIC_SHARED_DB: path.join(dir, "shared.db") } as NodeJS.ProcessEnv;
    try {
      // two "servers" are two limiter closures over the same store
      const peopleA = sharedLimit("people-submit", 3, 1 / 600, env)!, peopleB = sharedLimit("people-submit", 3, 1 / 600, env)!, photo = sharedLimit("photo-submit", 3, 1 / 600, env)!;
      expect(peopleA).toBeTypeOf("function");
      const now = 1_000_000;
      const results: boolean[] = [];
      for (const take of [peopleA, peopleB, peopleA, peopleB, peopleA]) results.push((await take("203.0.113.9", now))!.ok);
      expect(results).toEqual([true, true, true, false, false]); // three tokens for both servers together
      expect((await photo("203.0.113.9", now))!.ok).toBe(true);  // another limiter, another bucket
    } finally { await closeSharedDb(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("a slow store builds no backlog for a flooding address: what cannot wait is refused without a lookup, never judged locally", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-slow-"));
    const db = await openSharedDb({ engine: "sqlite", file: path.join(dir, "shared.db") });
    let lookups = 0;
    const slow = async (): Promise<Db> => { lookups++; await new Promise((r) => setTimeout(r, 200)); return db; };
    const before = sharedRateFallbacks();
    try {
      // at most `burst` wait, whatever arrives
      const small = sharedBuckets({ name: "small", burst: 3, perSecond: 1, db: slow, timeoutMs: 5000 });
      const first = await Promise.all(Array.from({ length: 100 }, () => small("203.0.113.9", 1_000_000)));
      expect(first.filter((r) => r!.ok)).toHaveLength(3);
      expect(first.filter((r) => r && !r.ok)).toHaveLength(97);
      expect(lookups).toBe(3);
      // and of those, one that has waited past the time limit is not looked up
      lookups = 0;
      const big = sharedBuckets({ name: "big", burst: 50, perSecond: 1, db: slow, timeoutMs: 500 });
      const t0 = Date.now();
      const second = await Promise.all(Array.from({ length: 100 }, () => big("203.0.113.9", 1_000_000)));
      expect(Date.now() - t0).toBeLessThan(3000); // 50 lookups one after another would take 10 s
      expect(lookups).toBeLessThanOrEqual(4);
      expect(second.filter((r) => r!.ok)).toHaveLength(lookups);
      expect(second.every((r) => r !== null)).toBe(true);
      expect(sharedRateFallbacks()).toBe(before);
      expect((await big("203.0.113.9", 1_000_000))!.ok).toBe(true); // the backlog is gone: the next request is looked up again
    } finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("a store that does not answer in time does not hold the request", async () => {
    const s = await instance({ burst: 3, perSecond: 1, shared: sharedBuckets({ name: "api", burst: 3, perSecond: 1, timeoutMs: 50, db: () => new Promise<Db>(() => undefined) }) });
    try { expect((await s.get()).status).toBe(200); } finally { await s.close(); }
  });
});
