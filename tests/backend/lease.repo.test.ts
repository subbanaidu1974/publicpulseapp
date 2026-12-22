import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { parseMysqlUrl, type Db } from "../../server/data";
import { LeaseStore } from "../../server/data/repos/lease";
import { openSharedDb } from "../../server/shared/db";
import { LeaseUnavailable, runExclusive } from "../../server/shared/lease";

/** Job leases (S-266) on a SQLite file and, with MYSQL_TEST_URL, MySQL 8.4. Two handles stand for two servers. */
const T = 1_800_000_000_000;
const MIN = 60_000;

function suite(label: string, make: () => Promise<{ a: Db; b: Db; done: () => Promise<void> }>): void {
  describe(`job leases on ${label} @E2E-320`, { timeout: 60_000 }, () => {
    const on = async (fn: (a: LeaseStore, b: LeaseStore) => Promise<void>) => {
      const h = await make();
      try { await fn(new LeaseStore(h.a), new LeaseStore(h.b)); } finally { await h.done(); }
    };
    it("of many simultaneous claims exactly one wins, from either server", () => on(async (a, b) => {
      for (let round = 0; round < 5; round++) {
        const wins = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).claim("job" + round, "owner" + i, MIN, T)));
        expect(wins.filter(Boolean)).toHaveLength(1);
      }
    }));
    it("a live lease is refused, an expired lease of a dead owner is taken over, and the dead owner can no longer renew or release it", () => on(async (a, b) => {
      expect(await a.claim("sweep", "dead", MIN, T)).toBe(true);
      expect(await b.claim("sweep", "alive", MIN, T + MIN - 1)).toBe(false);
      expect(await b.claim("sweep", "alive", MIN, T + MIN)).toBe(true);
      expect(await a.renew("sweep", "dead", MIN, T + MIN + 1)).toBe(false);
      await a.release("sweep", "dead", T + 10 * MIN);
      expect((await b.get("sweep"))!.owner).toBe("alive");
    }));
    it("renewal keeps a long job's lease; after release the job is not due again until its interval has passed", () => on(async (a, b) => {
      expect(await a.claim("purge", "one", MIN, T)).toBe(true);
      expect(await a.renew("purge", "one", MIN, T + 50_000)).toBe(true);
      expect(await b.claim("purge", "two", MIN, T + 100_000)).toBe(false);
      await a.release("purge", "one", T + 600_000);
      expect(await b.claim("purge", "two", MIN, T + 599_999)).toBe(false);
      expect(await b.claim("purge", "two", MIN, T + 600_000)).toBe(true);
    }));
    it("runExclusive runs the work on one of two servers, once per interval, and releases the lease when the work throws", () => on(async (a, b) => {
      let ran = 0;
      const at = (store: LeaseStore, owner: string, t: number) => runExclusive("feed", { intervalMs: 10 * MIN, now: () => t, store: async () => store, owner }, async () => { ran++; });
      for (let slot = 0; slot < 4; slot++) {
        const r = await Promise.all([at(a, "a", T + slot * 10 * MIN), at(b, "b", T + slot * 10 * MIN)]);
        expect(r.filter((x) => x.ran)).toHaveLength(1);
        expect((await at(b, "b", T + slot * 10 * MIN + 5 * MIN)).ran).toBe(false); // a timer out of phase
      }
      expect(ran).toBe(4);
      await expect(runExclusive("bad", { intervalMs: 0, store: async () => a, owner: "a" }, () => { throw new Error("boom"); })).rejects.toThrow("boom");
      expect((await a.get("bad"))!.owner).toBe("");
      await runExclusive("erasure:x", { intervalMs: 0, once: true, store: async () => a, owner: "a" }, () => 1);
      expect(await a.get("erasure:x")).toBeUndefined();
    }));
    it("while the work runs the lease is renewed, so a second server cannot take a long job", () => on(async (a, b) => {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const first = runExclusive("long", { intervalMs: 0, ttlMs: 1500, store: async () => a, owner: "a" }, () => held);
      await new Promise((r) => setTimeout(r, 4500)); // three lease times; a lease this long survives a stall on a slow runner (300 ms did not on Windows CI)
      expect((await runExclusive("long", { intervalMs: 0, ttlMs: 1500, store: async () => b, owner: "b" }, () => 1)).ran).toBe(false);
      release();
      expect((await first).ran).toBe(true);
    }));
  });
}

describe("lease store unreachable @E2E-320", () => {
  it("the work is not run and the caller is told", async () => {
    let ran = 0;
    await expect(runExclusive("x", { intervalMs: 0, store: () => Promise.reject(new Error("connect ECONNREFUSED")) }, () => { ran++; })).rejects.toBeInstanceOf(LeaseUnavailable);
    expect(ran).toBe(0);
  });
});

suite("sqlite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lease-"));
  const cfg = { engine: "sqlite" as const, file: path.join(dir, "shared.db") };
  const a = await openSharedDb(cfg), b = await openSharedDb(cfg);
  return { a, b, done: async () => { await a.close(); await b.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev2_ls_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const url = new URL(URL_); url.pathname = "/" + name;
    const cfg = { engine: "mysql" as const, url: url.toString() };
    const env = { CIVIC_SHARED_DB_POOL: "2" };
    const a = await openSharedDb(cfg, env), b = await openSharedDb(cfg, env);
    return { a, b, done: async () => { await a.close(); await b.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
