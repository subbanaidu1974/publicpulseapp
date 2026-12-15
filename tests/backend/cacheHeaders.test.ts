import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionAsync, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { createIssuesRouter } from "../../server/civic/issues/routes";
import { resetExportRate } from "../../server/civic/issues/public";
import { clock, reportIssue } from "../../server/civic/issues/service";
import { scopeRouter } from "../../server/civic/scope";

/** Cache headers left open since wave 1 (S-268, decision L5): the scope export and issue media are for one person, so no shared cache may keep them. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "civic-cache-media-"));
process.env.CIVIC_MEDIA_DIR = dir;
let server: Server, base = "";
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]), Buffer.alloc(100, 0x11), Buffer.from([0xff, 0xd9])]);

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/scope", scopeRouter);
  app.use("/issues", createIssuesRouter((req, res, next) => { const p = req.header("x-person"); if (!p) return void res.status(401).json({ error: "auth" }); req.person = { id: p, tier: "T1" }; next(); }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => { resetDbForTests(); migrate(); await loadDemoGeoAsync(); resetExportRate(); clock.now = () => new Date(); });

describe("scope export header", () => {
  it("@E2E-510 the journalist's export is Cache-Control private, while the public export of the same bytes stays public", async () => {
    await reportIssue("rp1", { category: "water", village_lgd: "DEMO-V-KLR", description_en: "Handpump broken near school", lat: 16.2, lon: 80.1 } as never);
    const id = randomUUID(), now = new Date().toISOString();
    await identityDb().run("INSERT INTO persons (id, created_at, eligible_from) VALUES (?,?,?)", [id, now, now]);
    await grantRoleAsync("system", id, "journalist", null, null);
    const token = await createSessionAsync(id);
    const sc = await fetch(`${base}/scope/export`, { headers: { authorization: "Bearer " + token } });
    expect(sc.status).toBe(200);
    expect(sc.headers.get("cache-control")).toBe("private, max-age=300");
    expect(sc.headers.get("cache-control")).not.toMatch(/public/);
    const pub = await fetch(`${base}/issues/export`);
    expect(pub.status).toBe(200);
    expect(pub.headers.get("cache-control")).toMatch(/^public/); // identical for every caller: unchanged
  });
});

describe("issue media header", () => {
  it("@E2E-511 an issue photo is private, whether the owner or someone else reads it", async () => {
    const up = await fetch(`${base}/issues/media`, { method: "POST", headers: { "x-person": "p1", "content-type": "image/jpeg" }, body: jpeg() });
    expect(up.status).toBe(201);
    const m = (await up.json()) as { id: string; ref: string };
    const rep = await fetch(`${base}/issues`, { method: "POST", headers: { "x-person": "p1", "content-type": "application/json" }, body: JSON.stringify({ category: "roads", village_lgd: "DEMO-V-KLR", description_en: "Big pothole by the school", photo_ref: m.ref }) });
    expect(rep.status).toBe(201);
    for (const who of ["p1", "p2"]) {
      const r = await fetch(`${base}/issues/media/${m.id}`, { headers: { "x-person": who } });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toMatch(/^private\b/);
      expect(r.headers.get("cache-control")).not.toMatch(/public/);
    }
  });
});
