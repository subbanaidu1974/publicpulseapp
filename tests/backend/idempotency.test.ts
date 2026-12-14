import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import mysql from "mysql2/promise";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { IdempotencyStore } from "../../server/data/repos/idempotency";
import { defaultJobs } from "../../server/civic/jobs";
import { KEEP_MS, STALE_MS, canonical, closeIdempotencyStore, idempotencyDbFile, idempotencyStore, idempotent, purgeIdempotency } from "../../server/http/idempotency";

/** The Idempotency-Key record and middleware (S-265). Runs on SQLite and, when MYSQL_TEST_URL is set, MySQL 8.4. */
type Made = { db: Db; second: () => Db; done: () => Promise<void> };
const uuid = () => crypto.randomUUID();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error("condition never came true"); };

async function serve(store: IdempotencyStore) {
  const state = { runs: 0, now: T0, gate: null as Promise<void> | null };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { const id = req.get("x-person"); if (id) req.person = { id, tier: "T1" }; next(); });
  const guard = idempotent({ store: async () => store, now: () => state.now });
  const thrower: express.RequestHandler = (req, _res, next) => { if (req.body?.mode !== "throw") return next(); state.runs++; throw new Error("boom"); };
  app.post("/things/:id", guard, thrower, async (req, res) => {
    const run = ++state.runs;
    if (state.gate) await state.gate;
    const want = Number(req.body?.status ?? 201);
    if (req.body?.mode === "empty") return void res.status(204).end();
    res.status(want).json({ run, said: req.body?.text ?? null, secret_answer: "visible only to the caller" });
  });
  app.use((err: Error, _q: express.Request, res: express.Response, _n: express.NextFunction) => { void err; res.status(500).send("failed"); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (o: { key?: string; person?: string | null; body?: unknown; at?: string }) => {
    const r = await fetch(base + (o.at ?? "/things/1"), {
      method: "POST", body: JSON.stringify(o.body ?? { text: "hello" }),
      headers: { "content-type": "application/json", ...(o.key !== undefined ? { "idempotency-key": o.key } : {}), ...(o.person === null ? {} : { "x-person": o.person ?? "person-aaaa-1111" }) },
    });
    const text = await r.text();
    let json: any = text; // eslint-disable-line @typescript-eslint/no-explicit-any
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, replayed: r.headers.get("idempotency-replayed"), retry: r.headers.get("retry-after") };
  };
  return { state, post, close: () => { server.close(); } };
}

function suite(label: string, make: () => Promise<Made>): void {
  describe(`Idempotency-Key record on ${label} (S-265) @E2E-373`, { timeout: 60_000 }, () => {
    const open: (() => Promise<void> | void)[] = [];
    afterEach(async () => { for (const f of open.splice(0).reverse()) await f(); });
    const setUp = async () => {
      const m = await make();
      open.push(m.done);
      const store = await IdempotencyStore.migrated(m.db);
      const app = await serve(store);
      open.push(app.close);
      return { ...app, store, db: m.db, second: m.second };
    };

    it("the store: one holder per key, only the holder completes or releases, expired rows are purged", async () => {
      const { store, db } = await setUp();
      const row = { k: "k1", claim: "c1", body_hash: "b", created_at: "2026-11-28T10:00:00.000Z", expires_at: "2026-11-29T10:00:00.000Z" };
      expect(await store.claim(row)).toBe(true);
      expect(await store.claim({ ...row, claim: "c2" })).toBe(false);
      await store.complete("k1", "c2", 201, "not mine");
      await store.release("k1", "c2");
      expect(await store.find("k1")).toEqual({ ...row, status: null, response: null });
      await store.complete("k1", "c1", 201, "x".repeat(100_000)); // larger than a MySQL TEXT column
      const done = (await store.find("k1"))!;
      expect(done.status).toBe(201);
      expect(done.response).toHaveLength(100_000);
      expect(await store.purge("2026-11-29T09:59:59.999Z")).toBe(0);
      expect(await store.purge("2026-11-29T10:00:00.000Z")).toBe(1);
      expect(await store.count()).toBe(0);
      await IdempotencyStore.migrated(db); // a second start applies nothing and does not fail
    });

    it("without the header nothing changes; with it, a repeat gets the saved answer and the route does not run again", async () => {
      const { post, state, store } = await setUp();
      await post({}); await post({});
      expect(state.runs).toBe(2);
      expect(await store.count()).toBe(0);
      const key = uuid();
      const first = await post({ key, body: { text: "a", n: 1 } });
      const again = await post({ key: key.toUpperCase(), body: { n: 1, text: "a" } });
      expect(first).toMatchObject({ status: 201, replayed: null, json: { run: 3, said: "a" } });
      expect(again).toMatchObject({ status: 201, replayed: "true" });
      expect(again.json).toEqual(first.json);
      expect(state.runs).toBe(3);
      expect(await store.count()).toBe(1);
    });

    it("the same key with another body is refused; another person or another address is another record", async () => {
      const { post, state, store } = await setUp();
      const key = uuid();
      await post({ key });
      const other = await post({ key, body: { text: "changed" } });
      expect(other.status).toBe(422);
      expect(other.json).toMatchObject({ error: "idempotency_key_reused", code: "idempotency_key_reused", request_id: expect.any(String) });
      expect((await post({ key, at: "/things/1?x=2" })).status).toBe(422);
      expect(state.runs).toBe(1);
      expect((await post({ key, person: "person-bbbb-2222" })).status).toBe(201);
      expect((await post({ key, at: "/things/2" })).status).toBe(201);
      expect(state.runs).toBe(3);
      expect(await store.count()).toBe(3);
    });

    it("a key that is not a UUID is refused, and a request with no person is never recorded", async () => {
      const { post, state, store } = await setUp();
      for (const key of ["", "abc", "x".repeat(36)]) {
        const r = await post({ key });
        expect(r.status, key).toBe(400);
        expect(r.json.code).toBe("bad_idempotency_key");
      }
      expect(state.runs).toBe(0);
      const key = uuid();
      await post({ key, person: null }); await post({ key, person: null });
      expect(state.runs).toBe(2);
      expect(await store.count()).toBe(0);
    });

    it("the row holds no person id, key, request or readable answer", async () => {
      const { post, db } = await setUp();
      const key = uuid();
      await post({ key, body: { text: "private words" } });
      const dump = JSON.stringify(await db.all("SELECT * FROM api_idempotency"));
      for (const secret of ["person-aaaa-1111", key, "private words", "visible only to the caller", "/things/1"]) expect(dump).not.toContain(secret);
    });

    it("while the first request runs, a repeat is told to wait; of many at once exactly one runs and one record exists", async () => {
      const { post, state, store } = await setUp();
      let open_!: () => void;
      state.gate = new Promise<void>((r) => { open_ = r; });
      const key = uuid();
      const many = Array.from({ length: 12 }, () => post({ key }));
      let answered = 0;
      for (const p of many) void p.then(() => answered++);
      await until(async () => answered === 11);
      expect(state.runs).toBe(1);
      expect(await store.count()).toBe(1);
      const waiting = await post({ key });
      expect(waiting).toMatchObject({ status: 409, retry: "1", json: { code: "idempotency_in_progress" } });
      open_();
      const all = await Promise.all(many);
      expect(all.map((r) => r.status).sort()).toEqual([201, ...Array(11).fill(409)]);
      expect(await post({ key })).toMatchObject({ status: 201, replayed: "true", json: { run: 1 } });
    });

    it("two servers sharing one database still run the request once", async () => {
      const { post, state, store, second } = await setUp();
      const db2 = second();
      const other = await serve(await IdempotencyStore.migrated(db2));
      open.push(other.close);
      const key = uuid();
      const all = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? other.post({ key }) : post({ key }))));
      expect(state.runs + other.state.runs).toBe(1);
      expect(all.filter((r) => r.status === 201 && !r.replayed)).toHaveLength(1);
      expect(all.every((r) => r.status === 201 || r.status === 409)).toBe(true);
      expect(await store.count()).toBe(1);
    });

    it("a refusal that would repeat is saved; a failure that may pass is not", async () => {
      const { post, state, store } = await setUp();
      const k1 = uuid();
      await post({ key: k1, body: { status: 400 } });
      expect(await post({ key: k1, body: { status: 400 } })).toMatchObject({ status: 400, replayed: "true" });
      expect(state.runs).toBe(1);
      for (const status of [408, 425, 429, 500, 503]) {
        const key = uuid(), before = state.runs;
        expect((await post({ key, body: { status } })).status).toBe(status);
        expect((await post({ key, body: { status } })).replayed).toBeNull();
        expect(state.runs, String(status)).toBe(before + 2);
      }
      expect(await store.count()).toBe(1);
    });

    it("an answer that is not JSON (empty, or the framework's error page) gives the key up", async () => {
      const { post, state, store } = await setUp();
      for (const mode of ["empty", "throw"]) {
        const key = uuid(), before = state.runs;
        await post({ key, body: { mode } });
        await until(async () => (await store.count()) === 0);
        await post({ key, body: { mode } });
        expect(state.runs, mode).toBe(before + 2);
        await until(async () => (await store.count()) === 0);
      }
    });

    it("a record lasts 24 hours; a first request that never finished is taken over after a minute", async () => {
      const { post, state, store } = await setUp();
      const key = uuid();
      await post({ key });
      state.now = T0 + KEEP_MS - 1;
      expect((await post({ key })).replayed).toBe("true");
      state.now = T0 + KEEP_MS;
      expect(await post({ key })).toMatchObject({ replayed: null, json: { run: 2 } });
      state.now = T0;
      let open_!: () => void;
      state.gate = new Promise<void>((r) => { open_ = r; });
      const stuck = uuid(), first = post({ key: stuck });
      await until(async () => state.runs === 3);
      state.gate = null;
      state.now = T0 + STALE_MS - 1;
      expect((await post({ key: stuck })).status).toBe(409);
      state.now = T0 + STALE_MS;
      const second_ = await post({ key: stuck });
      expect(second_).toMatchObject({ status: 201, json: { run: 4 } });
      open_();
      expect((await first).json.run).toBe(3);
      expect((await post({ key: stuck })).json).toEqual(second_.json); // the late first request does not overwrite the record
      expect(await store.count()).toBe(2);
    });

    it("when the record cannot be used the request is refused, not run unprotected", async () => {
      const { post, state, db } = await setUp();
      await db.exec("DROP TABLE api_idempotency");
      const r = await post({ key: uuid() });
      expect(r).toMatchObject({ status: 503, json: { code: "idempotency_unavailable" } });
      expect(state.runs).toBe(0);
    });
  });
}

suite("sqlite", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-idem-"));
  const dbs = [SqliteDb.open(path.join(dir, "i.db"))];
  return {
    db: dbs[0], second: () => { const d = SqliteDb.open(path.join(dir, "i.db")); dbs.push(d); return d; },
    done: async () => { for (const d of dbs) await d.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev4_idem_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const dbs = [new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 3 })];
    return {
      db: dbs[0], second: () => { const d = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 2 }); dbs.push(d); return d; }, // a migration holds one connection for its lock and needs another
      done: async () => { for (const d of dbs) await d.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); },
    };
  });
}

describe("the server's own idempotency database (S-265) @E2E-373", () => {
  const keep = { own: process.env.CIVIC_IDEMPOTENCY_DB, base: process.env.CIVIC_DB };
  const set = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  afterAll(async () => { set("CIVIC_IDEMPOTENCY_DB", keep.own); set("CIVIC_DB", keep.base); await closeIdempotencyStore(); });

  it("is a file of its own, derived from CIVIC_DB unless named, and in memory under the tests", () => {
    set("CIVIC_IDEMPOTENCY_DB", undefined); set("CIVIC_DB", undefined);
    expect(idempotencyDbFile()).toBe(":memory:");
    set("CIVIC_DB", path.join("data", "civic.db"));
    expect(idempotencyDbFile()).toBe(path.join("data", "civic.idempotency.db"));
    set("CIVIC_DB", "somewhere" + path.sep);
    expect(idempotencyDbFile()).toBe(path.join("somewhere", "idempotency.db"));
    set("CIVIC_IDEMPOTENCY_DB", "elsewhere.db");
    expect(idempotencyDbFile()).toBe("elsewhere.db");
  });

  it("is opened and migrated on first use, survives reopening, and the hourly job purges it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-idem-own-"));
    try {
      set("CIVIC_IDEMPOTENCY_DB", path.join(dir, "sub", "i.db"));
      const s = await idempotencyStore();
      expect(await idempotencyStore()).toBe(s);
      await s.claim({ k: "old", claim: "c", body_hash: "b", created_at: "2026-11-01T00:00:00.000Z", expires_at: "2026-11-02T00:00:00.000Z" });
      await closeIdempotencyStore();
      expect(await (await idempotencyStore()).count()).toBe(1);
      expect(await purgeIdempotency(new Date("2026-11-03T00:00:00Z"))).toEqual({ purged: 1 });
      const job = defaultJobs().find((j) => j.name === "purgeIdempotency")!;
      expect(job.intervalMs).toBe(3_600_000);
      expect(await job.run(new Date())).toEqual({ purged: 0 });
      await closeIdempotencyStore();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!process.env.MYSQL_TEST_URL)("is opened on MySQL with CIVIC_IDEMPOTENCY_DB_URL, and needs no DDL right once the job has migrated it", { timeout: 60_000 }, async () => {
    const base = process.env.MYSQL_TEST_URL!, u = parseMysqlUrl(base), own = process.env.CIVIC_IDEMPOTENCY_DB_URL;
    const tag = crypto.randomBytes(4).toString("hex"), name = "pp_dev3_idem_" + tag, user = "pp_dev3_u" + tag, secret = crypto.randomBytes(12).toString("hex");
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    try {
      await root.query(`CREATE DATABASE ${name}`);
      const url = new globalThis.URL(base); url.pathname = "/" + name;
      const admin = new MysqlDb({ ...parseMysqlUrl(url.toString()), poolSize: 2 });
      await IdempotencyStore.ensureSchema(admin); // what the db-migrate job does
      await admin.close();
      await root.query(`CREATE USER '${user}'@'%' IDENTIFIED BY '${secret}'`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${name}.* TO '${user}'@'%'`);
      url.username = user; url.password = secret;
      process.env.CIVIC_IDEMPOTENCY_DB_URL = url.toString();
      const s = await idempotencyStore();
      expect(await idempotencyStore()).toBe(s);
      expect(await s.claim({ k: "k", claim: "c", body_hash: "b", created_at: "2026-11-01T00:00:00.000Z", expires_at: "2026-11-02T00:00:00.000Z" })).toBe(true);
      await closeIdempotencyStore();
      expect(await (await idempotencyStore()).count()).toBe(1); // another server, or the next start
      expect(await purgeIdempotency(new Date("2026-11-03T00:00:00Z"))).toEqual({ purged: 1 });
    } finally {
      await closeIdempotencyStore();
      if (own === undefined) delete process.env.CIVIC_IDEMPOTENCY_DB_URL; else process.env.CIVIC_IDEMPOTENCY_DB_URL = own;
      await root.query(`DROP USER IF EXISTS '${user}'@'%'`);
      await root.query(`DROP DATABASE IF EXISTS ${name}`);
      await root.end();
    }
  });

  it("writes the same body the same way whatever the key order", () => {
    expect(canonical({ b: 1, a: [{ d: null, c: "x" }], z: undefined })).toBe('{"a":[{"c":"x","d":null}],"b":1}');
    expect(canonical(Buffer.from("hi"))).toBe('{"bytes":"aGk="}');
    expect(canonical(undefined)).toBe("null");
  });
});
