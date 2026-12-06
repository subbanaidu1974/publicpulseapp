import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { identityDb, issuesDb } from "../../server/civic/core/asyncBridge";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { dbMetricLines } from "../../server/data/observe";
import { contentDb, setContentDb } from "../../server/media/db";
import { PROBE_KEY, objectStoreProbe, registerMediaChecks } from "../../server/media/health";
import { LocalObjectStore, type ObjectStore } from "../../server/media/objectStore";
import { setObjectStore } from "../../server/media/service";
import { obsRouter, resetObsRegistryForTests, setLogSink, type ReadyDeps } from "../../server/obs";

const deps: ReadyDeps = {
  dbPing: () => undefined,
  migrations: () => ({ registered: 1, applied: 1, pending: [], drift: [] }),
  jobs: () => ({ started: false, alarm: null, jobs: [] }),
  demoProvenance: () => [],
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-media-health-"));
let server: Server; let base: string;
beforeAll(async () => {
  const app = express();
  app.use(obsRouter(deps, {}));
  server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((r) => { server.close(() => r()); }); fs.rmSync(tmp, { recursive: true, force: true }); });
afterEach(() => { resetObsRegistryForTests(); setLogSink(() => undefined); setObjectStore(null); setContentDb(null); });

const ready = async () => { const r = await fetch(`${base}/readyz`); return { status: r.status, body: await r.json() }; };

/** A store whose calls are counted and that can be told to fail. */
function stub(failOn: "none" | "head" | "put" = "none") {
  const log: string[] = [];
  const local = new LocalObjectStore(path.join(tmp, "store-" + Math.random().toString(36).slice(2)), "secret");
  const s: ObjectStore = {
    kind: "local",
    put: async (k, d) => { log.push("put"); if (failOn === "put") throw new Error("read-only file system"); return local.put(k, d); },
    get: (k) => local.get(k),
    head: async (k) => { log.push("head"); if (failOn === "head") throw new Error("connect ECONNREFUSED internal-host:9000"); return local.head(k); },
    delete: async (k) => { log.push("delete"); return local.delete(k); },
    list: (p) => local.list(p),
    presignPut: (k, o) => local.presignPut(k, o),
    presignGet: (k, o) => local.presignGet(k, o),
  };
  return { s, log, local };
}

describe("object store readiness probe (S-267) @E2E-351", () => {
  it("reads on every probe, writes and removes its own key only now and then, and leaves nothing behind", async () => {
    const { s, log, local } = stub();
    let t = 1_000_000;
    const probe = objectStoreProbe(() => s, { writeEveryMs: 60_000, now: () => t });
    await probe();
    expect(log).toEqual(["head", "put", "delete"]);
    await probe();
    expect(log).toEqual(["head", "put", "delete", "head"]); // within the window: read only
    t += 61_000;
    await probe();
    expect(log.slice(-3)).toEqual(["head", "put", "delete"]);
    expect(await local.head(PROBE_KEY)).toBeNull();
  });

  it("a store that cannot be written fails the probe, and the write is retried at the next probe", async () => {
    const { s, log } = stub("put");
    const probe = objectStoreProbe(() => s, { now: () => 5 });
    await expect(probe()).rejects.toThrow("read-only");
    await expect(probe()).rejects.toThrow("read-only");
    expect(log.filter((x) => x === "put")).toHaveLength(2);
  });
});

describe("media checks in /readyz (S-267) @E2E-351", () => {
  it("are not registered while uploads are off", async () => {
    registerMediaChecks({});
    expect(Object.keys((await ready()).body.checks)).toEqual(["db", "migrations", "auditChain", "dataProvenance"]);
  });

  it("report a failing object store without taking the server out of service, and never show its error", async () => {
    process.env.MEDIA_DB = ":memory:";
    try {
      registerMediaChecks({ MEDIA_UPLOADS_ENABLED: "1" });
      setObjectStore(stub("head").s);
      const r = await ready();
      expect(r.status).toBe(200);
      expect(r.body.checks.objectStore).toEqual({ ok: false, detail: "failed", required: false });
      expect(r.body.checks.contentStore).toEqual({ ok: true, required: false });
      expect(JSON.stringify(r.body)).not.toContain("internal-host");
      const res = await fetch(`${base}/metrics`);
      expect(await res.text()).toContain('pulse_ready_check{check="objectStore"} 0');
    } finally { delete process.env.MEDIA_DB; }
  });

  it("answer 503 when READY_REQUIRE_OBJECT_STORE=1, and pass with a healthy store", async () => {
    process.env.MEDIA_DB = ":memory:";
    try {
      const off = registerMediaChecks({ MEDIA_UPLOADS_ENABLED: "1", READY_REQUIRE_OBJECT_STORE: "1" });
      setObjectStore(stub("head").s);
      const bad = await ready();
      expect(bad.status).toBe(503);
      expect(bad.body.checks.objectStore).toEqual({ ok: false, detail: "failed" });
      setObjectStore(stub().s);
      const good = await ready();
      expect(good.status).toBe(200);
      expect(good.body.checks.objectStore).toEqual({ ok: true });
      off();
      expect(Object.keys((await ready()).body.checks)).not.toContain("objectStore");
    } finally { delete process.env.MEDIA_DB; }
  });
});

describe("integrated database handles are timed (S-267) @E2E-352", () => {
  it("the identity, issues and content handles count their calls in the database metrics", async () => {
    resetDbForTests(); migrate();
    process.env.MEDIA_DB = ":memory:";
    try {
      const count = (store: string): number => {
        const line = dbMetricLines().find((l) => l.startsWith(`pulse_db_queries_total{store="${store}"}`));
        return line ? Number(line.split(" ")[1]) : 0;
      };
      const before = { identity: count("identity"), issues: count("issues"), content: count("content") };
      await identityDb().get("SELECT COUNT(*) AS n FROM persons");
      await issuesDb().get("SELECT COUNT(*) AS n FROM sqlite_master");
      await (await contentDb()).get("SELECT COUNT(*) AS n FROM media_object");
      expect(count("identity")).toBe(before.identity + 1);
      expect(count("issues")).toBe(before.issues + 1);
      expect(count("content")).toBe(before.content + 1);
      // statements inside a transaction are timed too
      await identityDb().tx(async (t) => { await t.get("SELECT 1 AS n"); await t.get("SELECT 2 AS n"); });
      expect(count("identity")).toBe(before.identity + 3);
    } finally { delete process.env.MEDIA_DB; }
  });
});
