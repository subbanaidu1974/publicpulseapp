import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebhookAuth, webhookSignature } from "../../server/civic/channels/webhook";
import { closeSharedDb, sharedDb } from "../../server/shared/db";

/**
 * S-264: the IVR webhook replay guard on the shared store. Two "servers" are two auth middlewares (each with its own memory) over one store.
 */
const ENV = ["CIVIC_SHARED_DB", "CIVIC_SHARED_DB_URL", "CIVIC_IVR_WEBHOOK_SECRET", "CIVIC_IVR_ALLOWED_IPS"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const SECRET = "replay-secret";
let dir = "";

beforeEach(() => { for (const k of ENV) delete process.env[k]; process.env.CIVIC_IVR_WEBHOOK_SECRET = SECRET; });
afterEach(async () => {
  await closeSharedDb();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const NOW = 9_000_000_000_000;
type Out = { status: number; reason?: string; passed: boolean };
async function call(auth: ReturnType<typeof createWebhookAuth>, ts: string, body: string): Promise<Out> {
  const req = { headers: { "x-civic-timestamp": ts, "x-civic-signature": webhookSignature(SECRET, ts, body) }, rawBody: Buffer.from(body), socket: {}, ip: "203.0.113.5" } as unknown as Request;
  return new Promise((resolve) => {
    const out: Out = { status: 200, passed: false };
    const res = { status(c: number) { out.status = c; return this; }, json(b: { reason?: string }) { out.reason = b.reason; resolve(out); return this; } } as unknown as Response;
    const next: NextFunction = () => { out.passed = true; resolve(out); };
    void auth(req, res, next);
  });
}

describe("webhook replay guard on the shared store @E2E-353", () => {
  it("a signature accepted by one server is refused by another, and stored only as a keyed hash", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-"));
    process.env.CIVIC_SHARED_DB = path.join(dir, "shared.db");
    const a = createWebhookAuth(() => NOW), b = createWebhookAuth(() => NOW);
    const ts = String(NOW), body = '{"from":"9876500301"}';
    expect((await call(a, ts, body)).passed).toBe(true);
    expect(await call(b, ts, body)).toMatchObject({ status: 401, reason: "replay", passed: false }); // b's memory is empty; the store remembers
    expect((await call(a, ts, body)).reason).toBe("replay"); // a's own memory still refuses too
    expect((await call(b, ts, '{"from":"9876500302"}')).passed).toBe(true); // another signature is another request
    const rows = await (await sharedDb()).all<{ key_hash: string; scope: string }>("SELECT key_hash, scope FROM edge_bucket");
    expect(rows.filter((r) => r.scope === "ivr-webhook-replay")).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(webhookSignature(SECRET, ts, body));
  });

  it("without a shared store each server keeps its own replay memory, as before", async () => {
    const a = createWebhookAuth(() => NOW), b = createWebhookAuth(() => NOW);
    const ts = String(NOW), body = "{}";
    expect((await call(a, ts, body)).passed).toBe(true);
    expect((await call(a, ts, body)).reason).toBe("replay");
    expect((await call(b, ts, body)).passed).toBe(true); // per server only
  });

  it("a store that cannot be opened leaves the server's own memory to decide", async () => {
    process.env.CIVIC_SHARED_DB = path.join(os.tmpdir(), "no-such-dir-" + Date.now(), "x", "shared.db");
    const a = createWebhookAuth(() => NOW);
    const ts = String(NOW), body = '{"x":1}';
    expect((await call(a, ts, body)).passed).toBe(true);
    expect((await call(a, ts, body)).reason).toBe("replay");
  });
});
