import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { contentDb, setContentDb } from "../../server/media/db";
import { closeIdempotencyStore } from "../../server/http/idempotency";
import { createMediaStoreRouter } from "../../server/media/router";
import { mkPerson } from "./notify/helpers";
import { auditDb } from "../../server/civic/core/asyncBridge";

/** Upload completion with an Idempotency-Key (S-265 for S-258). All files are made up here. */
let server: Server;
let origin = "";
let dir = "";
const saved = { ...process.env };

beforeAll(async () => {
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  const app = express();
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  app.use((_req, res) => { res.status(404).json({ error: "fell through" }); });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; });
beforeEach(async () => {
  await closeIdempotencyStore();
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-idem-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); await closeIdempotencyStore(); fs.rmSync(dir, { recursive: true, force: true }); });

const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = (tail: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-data" + tail), Buffer.from([0xff, 0xd9])]);
const M = "/api/v1/civic/media";
async function call(method: string, p: string, token: string, o: { body?: unknown; key?: string } = {}) {
  const r = await fetch(origin + p, { method, headers: { ...(o.body === undefined ? {} : { "content-type": "application/json" }), authorization: "Bearer " + token, ...(o.key ? { "Idempotency-Key": o.key } : {}) }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  let json: Record<string, any> = {};
  try { json = JSON.parse(await r.text()); } catch { /* none */ }
  return { status: r.status, json, replayed: r.headers.get("idempotency-replayed") };
}
/** An upload whose file has arrived and which is waiting to be completed. */
async function waiting(who: { token: string }, tail: string, tampered = false): Promise<string> {
  const file = jpeg(tail);
  const t = await call("POST", M + "/uploads", who.token, { body: { purpose: "issue_photo", filename: "p.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: tampered ? "0".repeat(64) : crypto.createHash("sha256").update(file).digest("hex") } });
  expect(t.status, JSON.stringify(t.json)).toBe(201);
  expect((await fetch(origin + t.json.url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(file) })).status).toBe(200);
  return t.json.upload_id;
}
const done = (id: string) => `${M}/uploads/${id}/complete`;
const KEY = () => crypto.randomUUID();
const audits = async (): Promise<number> => (await auditDb().get("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'media.ready'") as { c: number }).c;

describe("upload completion is safe to repeat with an Idempotency-Key (S-265, S-258) @E2E-358", () => {
  it("the same key gives the same answer again and completes once; without a key the second call is still refused", async () => {
    const p = await mkPerson();
    const id = await waiting(p, "a");
    const key = KEY();
    const first = await call("POST", done(id), p.token, { key });
    expect([first.status, first.json, first.replayed]).toEqual([200, { media_id: id, state: "ready" }, null]);
    const again = await call("POST", done(id), p.token, { key });
    expect([again.status, again.json, again.replayed]).toEqual([200, { media_id: id, state: "ready" }, "true"]);
    expect(await audits()).toBe(1); // the work was not repeated
    const noKey = await call("POST", done(id), p.token);
    expect([noKey.status, noKey.json.code]).toEqual([409, "already_completed"]); // old clients unchanged
    const otherKey = await call("POST", done(id), p.token, { key: KEY() });
    expect([otherKey.status, otherKey.json.code]).toEqual([409, "already_completed"]);
  });

  it("two requests with one key at the same moment complete the upload once", async () => {
    const p = await mkPerson();
    const id = await waiting(p, "b");
    const key = KEY();
    const [x, y] = await Promise.all([call("POST", done(id), p.token, { key }), call("POST", done(id), p.token, { key })]);
    const statuses = [x.status, y.status].sort();
    expect(statuses[0]).toBe(200); // one ran
    expect([200, 409]).toContain(statuses[1]); // the other replayed it, or was told the first has not finished
    if (statuses[1] === 409) expect([x, y].find((r) => r.status === 409)!.json.code).toBe("idempotency_in_progress");
    expect(await audits()).toBe(1);
    expect((await call("POST", done(id), p.token, { key })).replayed).toBe("true");
  });

  it("a refusal is saved too (a rejected file stays rejected), a bad key is refused, and keys are per person", async () => {
    const p = await mkPerson(), q = await mkPerson();
    const bad = await waiting(p, "c", true);
    const key = KEY();
    const first = await call("POST", done(bad), p.token, { key });
    expect([first.status, first.json.code]).toEqual([422, "hash_mismatch"]);
    const again = await call("POST", done(bad), p.token, { key });
    expect([again.status, again.json.code, again.replayed]).toEqual([422, "hash_mismatch", "true"]);
    expect((await call("POST", done(bad), p.token, { key: "not-a-uuid" })).json.code).toBe("bad_idempotency_key");
    // Another person using the same key and the same upload id is not given the first person's answer.
    const stranger = await call("POST", done(bad), q.token, { key });
    expect([stranger.status, stranger.replayed]).toEqual([404, null]);
  });

  it("a key used on an unknown upload gets the same refusal again, and does not block the real upload", async () => {
    const p = await mkPerson();
    const id = await waiting(p, "d");
    const key = KEY();
    const early = await call("POST", done("0".repeat(32)), p.token, { key }); // unknown upload
    expect(early.status).toBe(404);
    // a repeat of the unknown id answers the same
    expect((await call("POST", done("0".repeat(32)), p.token, { key })).replayed).toBe("true");
    // The real upload still completes with its own key.
    expect((await call("POST", done(id), p.token, { key: KEY() })).status).toBe(200);
  });
});
