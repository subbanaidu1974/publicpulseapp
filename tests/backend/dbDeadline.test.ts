import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { DbBusyError, MysqlDb, SqliteDb, connectWaitMs, parseMysqlUrl, type Db } from "../../server/data";
import { asyncRoute } from "../../server/data/http";
import { dbBusyHandler } from "../../server/http/busy";

// S-302 (decision L4): a call that waits longer than the deadline for a MySQL connection is answered 503 with Retry-After. MySQL tests run when
// MYSQL_TEST_URL is set and show as skipped otherwise.
const URL_ = process.env.MYSQL_TEST_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function serve(db: Db) {
  const app = express();
  app.get("/list", asyncRoute(async (_req, res) => { res.json({ rows: await db.all("SELECT 1 AS one") }); }));
  app.use(dbBusyHandler());
  app.use((_e: unknown, _rq: express.Request, res: express.Response, _n: express.NextFunction) => { res.status(500).json({ error: "internal" }); });
  const server = await new Promise<import("node:http").Server>((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

describe("connection wait deadline setting @E2E-505", () => {
  it("is 10 s by default, can be changed, and 0 turns it off", () => {
    expect(connectWaitMs({})).toBe(10_000);
    expect(connectWaitMs({ PP_DB_CONNECT_WAIT_SECONDS: "3" })).toBe(3_000);
    expect(connectWaitMs({ PP_DB_CONNECT_WAIT_SECONDS: "0" })).toBe(0);
    expect(connectWaitMs({ PP_DB_CONNECT_WAIT_SECONDS: "junk" })).toBe(10_000);
  });
  it("a store on SQLite is untouched: it never raises the busy error and its route answers 200", async () => {
    const db = SqliteDb.open(":memory:");
    const s = await serve(db);
    try {
      const rows = await Promise.all(Array.from({ length: 30 }, () => db.all("SELECT 1 AS one")));
      expect(rows).toHaveLength(30);
      const r = await fetch(s.base + "/list");
      expect(r.status).toBe(200);
      expect(r.headers.get("retry-after")).toBeNull();
    } finally { await s.close(); await db.close(); }
  });
});

describe.skipIf(!URL_)("connection wait deadline on MySQL", () => {
  async function open(waitMs: number) {
    const name = "pp_t_" + crypto.randomBytes(5).toString("hex");
    const c = parseMysqlUrl(URL_!);
    const root = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_!, name), poolSize: 2, waitMs });
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  }
  const hold = (db: Db, seconds: number) => [1, 2].map(() => db.all(`SELECT SLEEP(${seconds}) AS s`));

  it("@E2E-502 every connection held: the request is answered 503 with Retry-After and the notice, about at the deadline", async () => {
    const { db, done } = await open(400);
    const s = await serve(db);
    try {
      const held = hold(db, 2);
      await sleep(150);
      const t0 = Date.now();
      const r = await fetch(s.base + "/list");
      const took = Date.now() - t0;
      expect(r.status).toBe(503);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
      const body = await r.json() as Record<string, unknown>;
      expect(body.message).toBe("service busy, try again");
      expect(body.code).toBe("service_busy");
      expect(took).toBeGreaterThanOrEqual(350);
      expect(took).toBeLessThan(1500);
      await expect(db.all("SELECT 1")).rejects.toBeInstanceOf(DbBusyError);
      await Promise.all(held);
    } finally { await s.close(); await done(); }
  });

  it("@E2E-503 when the connections are freed the same request succeeds", async () => {
    const { db, done } = await open(400);
    const s = await serve(db);
    try {
      const held = hold(db, 1);
      await sleep(100);
      expect((await fetch(s.base + "/list")).status).toBe(503);
      await Promise.all(held);
      // calls that gave up are still in the pool's queue and hand their connection straight back
      await sleep(100);
      const r = await fetch(s.base + "/list");
      expect(r.status).toBe(200);
      expect((await r.json() as { rows: unknown[] }).rows).toHaveLength(1);
    } finally { await s.close(); await done(); }
  });

  it("@E2E-505 with the deadline at 0 a waiting call is not refused: it waits and then succeeds", async () => {
    const { db, done } = await open(0);
    try {
      const held = hold(db, 1);
      await sleep(100);
      const rows = await db.all<{ one: number }>("SELECT 1 AS one");
      expect(rows[0].one).toBe(1);
      await Promise.all(held);
    } finally { await done(); }
  });

  it("a transaction waiting for a connection is refused the same way, and none is left open", async () => {
    const { db, done } = await open(300);
    try {
      const held = hold(db, 1);
      await sleep(100);
      await expect(db.tx(async (tx) => { await tx.run("SELECT 1"); })).rejects.toBeInstanceOf(DbBusyError);
      await Promise.all(held);
    } finally { await done(); }
  });
});
