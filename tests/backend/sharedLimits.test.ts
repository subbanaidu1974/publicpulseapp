import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMysqlUrl } from "../../server/data";
import { closeSharedDb, sharedDb } from "../../server/shared/db";

/**
 * S-264: the issue export limiter and the two missed-call limits on the shared store. Two "servers" are two routers (or a limiter with its
 * memory cleared) over one store, on a SQLite file and, with MYSQL_TEST_URL, on MySQL 8.4.
 */
const ENV = ["CIVIC_SHARED_DB", "CIVIC_SHARED_DB_URL", "CIVIC_SHARED_RATE_TIMEOUT_MS", "CIVIC_EXPORT_PER_HOUR", "CIVIC_CALLBACK_BUDGET_PER_HOUR"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const URL_ = process.env.MYSQL_TEST_URL;

type Store = { env: Record<string, string>; done: () => Promise<void> };

function suite(label: string, make: () => Promise<Store>): void {
  describe(`shared limits on ${label}`, { timeout: 60_000 }, () => {
    let store: Store;
    beforeAll(async () => {
      store = await make();
      for (const k of ENV) delete process.env[k];
      // the budget is read when the channels module loads; the long timeout keeps a busy machine from falling back to the local limit
      Object.assign(process.env, store.env, { CIVIC_SHARED_RATE_TIMEOUT_MS: "20000", CIVIC_EXPORT_PER_HOUR: "3", CIVIC_CALLBACK_BUDGET_PER_HOUR: "5" });
      await sharedDb();
    });
    afterAll(async () => {
      await closeSharedDb();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await store.done();
    });
    const rows = async () => (await sharedDb()).all<{ key_hash: string; scope: string }>("SELECT key_hash, scope FROM edge_bucket");

    it("@E2E-434 two servers give one missed-call limit per number and one hourly budget, and store no number", async () => {
      const { createChannelsRouter } = await import("../../server/civic/channels/routes");
      const server = async () => {
        const app = express();
        app.use(createChannelsRouter({ now: () => 5_000_000, sendSms: async () => undefined, createIssue: async () => ({ id: "x" }) }));
        const s = app.listen(0, "127.0.0.1");
        await new Promise((r) => s.once("listening", r));
        return {
          call: async (from: string) => {
            const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/missed-call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from }) });
            return { status: r.status, body: (await r.json()) as { error?: string; degraded?: boolean } };
          },
          close: () => new Promise((r) => s.close(r)),
        };
      };
      const a = await server(), b = await server();
      try {
        for (const s of [a, b, a]) expect((await s.call("9876501234")).status).toBe(202);
        // server B has seen this number once only; the shared bucket has seen it three times
        expect(await b.call("9876501234")).toEqual({ status: 429, body: { error: "too_many_requests" } });
        for (const s of [b, a]) expect((await s.call("9876505678")).status).toBe(202);
        // five callbacks between them: the common budget is used up although each server has used less
        expect(await a.call("9876509999")).toEqual({ status: 429, body: { error: "callback_budget_exhausted", degraded: true } });
        const stored = await rows();
        expect(stored.filter((r) => r.scope === "ivr-missed-phone")).toHaveLength(3);
        expect(stored.filter((r) => r.scope === "ivr-missed-budget")).toHaveLength(1);
        expect(JSON.stringify(stored)).not.toMatch(/98765\d{5}/); // a whole phone number, not 5 digits: a random hex key_hash can hold "98765" by chance
      } finally { await a.close(); await b.close(); }
    });

    it("@E2E-435 two servers give one export limit per address, and store no address", async () => {
      const { exportRateAllowAsync, resetExportRate } = await import("../../server/civic/issues/public");
      const t = 7_000_000, who = "203.0.113.77";
      resetExportRate(); // server A
      for (let i = 0; i < 2; i++) expect((await exportRateAllowAsync(who, t)).ok).toBe(true);
      resetExportRate(); // server B: its own memory is empty, the store is the same
      expect((await exportRateAllowAsync(who, t)).ok).toBe(true);
      expect(await exportRateAllowAsync(who, t)).toEqual({ ok: false, retryAfterSec: 1200 });
      expect((await exportRateAllowAsync("203.0.113.78", t)).ok).toBe(true);
      const stored = (await rows()).filter((r) => r.scope === "issue-export");
      expect(stored).toHaveLength(2);
      expect(JSON.stringify(stored)).not.toContain("203.0.113");
      resetExportRate();
    });
  });
}

suite("a SQLite file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "limits-"));
  return { env: { CIVIC_SHARED_DB: path.join(dir, "shared.db") }, done: async () => fs.rmSync(dir, { recursive: true, force: true }) };
});
if (URL_) suite("MySQL", async () => {
  const name = "pp_w4_rl_" + crypto.randomBytes(5).toString("hex");
  const u = parseMysqlUrl(URL_);
  const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
  await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const url = new globalThis.URL(URL_); url.pathname = "/" + name;
  return { env: { CIVIC_SHARED_DB_URL: url.toString() }, done: async () => { await root.query(`DROP DATABASE ${name}`); await root.end(); } };
});
