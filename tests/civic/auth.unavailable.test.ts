import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createSessionAsync, grantRoleAsync, migrate, requireAuth, requireRole, resetDbForTests } from "../../server/civic/core";
import { geoRouter } from "../../server/civic/geo/routes";
import { createPersonAsync } from "../../server/civic/identity/service";
import { CoreStore } from "../../server/data/repos/core";

/** A store that fails while a session or a role is checked is the server's fault (503), never a bad session (401). S-271. */
const tmp = path.join(os.tmpdir(), `civic-authfail-${process.pid}-${Date.now()}.db`);
let server: Server, base: string, admin = "";
const get = async (p: string, token?: string) => {
  const r = await fetch(base + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, retryAfter: r.headers.get("retry-after"), body: (await r.json()) as Record<string, unknown> };
};
const PATHS = ["/me", "/admin-only", "/geo/hamlets/review"];
const broken = () => Promise.reject(new Error("Queue limit reached."));

beforeAll(async () => {
  process.env.CIVIC_DB = tmp;
  resetDbForTests(); migrate();
  const a = await createPersonAsync({ phone: "+919876500811", pin: "4821", consentVersion: "v1" });
  await grantRoleAsync("system", a.id, "admin");
  admin = await createSessionAsync(a.id);
  const app = express();
  app.get("/me", requireAuth, (_req, res) => { res.json({ ok: true }); });
  app.get("/admin-only", requireRole("admin"), (_req, res) => { res.json({ ok: true }); });
  app.get("/boom", requireAuth, () => { throw new Error("handler failed"); });
  app.use("/geo", geoRouter);
  app.use((_e: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: "internal_error" }); });
  server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await new Promise<void>((r) => { server.close(() => r()); });
  resetDbForTests(); delete process.env.CIVIC_DB;
  for (const f of [tmp, tmp + "-wal", tmp + "-shm"]) fs.rmSync(f, { force: true });
});

describe("session and role checks when the store fails", () => {
  it.each([["the session lookup", "authRow"], ["the role names", "roleNames"]] as const)("answers 503 with Retry-After when %s fails", async (_n, method) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(CoreStore.prototype, method).mockImplementation(broken);
    for (const p of PATHS) {
      const r = await get(p, admin);
      expect(r, p).toEqual({ status: 503, retryAfter: "5", body: { error: "temporarily unavailable", code: "unavailable" } });
    }
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("Queue limit reached"));
  });
  it("answers 503 when the role check after sign-in fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(CoreStore.prototype, "holdsAny").mockImplementation(broken);
    vi.spyOn(CoreStore.prototype, "holds").mockImplementation(broken);
    for (const p of ["/admin-only", "/geo/hamlets/review"]) expect((await get(p, admin)).status, p).toBe(503);
  });
  it("still answers 401 for a missing or unknown token", async () => {
    for (const p of PATHS) {
      expect((await get(p)).status, p).toBe(401);
      expect((await get(p, "not-a-session")).status, p).toBe(401);
    }
  });
  it("leaves the error of a later handler to the error handler", async () => {
    expect((await get("/boom", admin)).status).toBe(500);
    expect((await get("/me", admin)).status).toBe(200);
  });
});
