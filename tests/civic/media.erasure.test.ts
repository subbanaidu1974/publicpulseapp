import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drainErasureOutboxAsync, migrate, pendingErasureCountAsync, resetDbForTests, useAuditWriter } from "../../server/civic/core";
import { SqliteDb, migrate as migrateData } from "../../server/data";
import { auditMigrations } from "../../server/data/schema/audit";
import { deleteAccountAsync } from "../../server/civic/identity/service";
import { contentDb, setContentDb } from "../../server/media/db";
import { eraseOwners, purgeErased } from "../../server/media/erasure";
import { runMediaPurge } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { defaultJobs } from "../../server/civic/jobs";
import { mkPerson } from "./notify/helpers";
import { auditDb, identityDb } from "../../server/civic/core/asyncBridge";

/** Erasing an account removes its media (S-262, wave 2). All files are made up here. */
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
beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-erase-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); });

const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = (tail: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-data" + tail), Buffer.from([0xff, 0xd9])]);
const M = "/api/v1/civic/media";
async function call(method: string, p: string, token?: string, body?: unknown) {
  const r = await fetch(origin + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: "Bearer " + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let json: Record<string, any> = {};
  try { json = JSON.parse(buf.toString("utf8")); } catch { /* bytes */ }
  return { status: r.status, json, buf };
}
/** A ready issue photo of the person; returns the media id. */
async function photo(who: { token: string }, tail: string): Promise<string> {
  const file = jpeg(tail);
  const t = await call("POST", M + "/uploads", who.token, { purpose: "issue_photo", filename: "p.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") });
  expect(t.status, JSON.stringify(t.json)).toBe(201);
  expect((await fetch(origin + t.json.url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(file) })).status).toBe(200);
  expect((await call("POST", `${M}/uploads/${t.json.upload_id}/complete`, who.token)).status).toBe(200);
  return t.json.upload_id;
}
const filesIn = (): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile() && e.name !== ".gitignore").map((e) => e.name) : []);
const auditActions = async (): Promise<string[]> => (await auditDb().all("SELECT action FROM audit_log") as { action: string }[]).map((r) => r.action);

describe("account erasure removes media (S-262) @E2E-338", () => {
  it("unlinks and soft-deletes every file of the erased person at once, removes the bytes soon after, and leaves other people's files", async () => {
    const gone = await mkPerson(), stays = await mkPerson();
    const m1 = await photo(gone, "one"), m2 = await photo(gone, "two"), m3 = await photo(stays, "three");
    expect(filesIn()).toHaveLength(3);
    const repo = new MediaRepo(await contentDb());
    expect((await repo.get(m1))!.owner_id).not.toBe("erased");

    const out = await deleteAccountAsync(gone.id);
    expect(out.pending_cross_store).toBe(false);
    expect(out.hooks).toContain("media.objects");
    for (const id of [m1, m2]) expect(await repo.get(id)).toMatchObject({ owner_id: "erased", state: "deleted" });
    expect(await repo.get(m3)).toMatchObject({ state: "ready" });
    expect((await call("GET", `${M}/${m3}/content`, stays.token)).status).toBe(200);
    expect((await call("GET", `${M}/${m3}/content`, gone.token)).status).toBe(401); // the account no longer signs in
    expect(await auditActions()).toContain("media.erased");

    const r = await purgeErased();
    expect(r).toEqual({ purged: 2, failed: 0 });
    expect(await repo.get(m1)).toBeUndefined();
    expect(filesIn()).toHaveLength(1);
    expect(await auditActions()).toContain("media.purge");
    expect(await purgeErased()).toEqual({ purged: 0, failed: 0 });
    // The audit rows carry counts only: no media id, no person id.
    const rows = await auditDb().all("SELECT actor, object, meta FROM audit_log WHERE action IN ('media.erased','media.purge')") as { actor: string; object: string; meta: string }[];
    for (const row of rows) expect(JSON.stringify(row)).not.toMatch(new RegExp(`${gone.id}|${m1}|${m2}`));
  });

  it("an upload still waiting when the account is erased cannot be completed and its leftover file goes with the purge", async () => {
    const gone = await mkPerson();
    const file = jpeg("pending");
    const t = await call("POST", M + "/uploads", gone.token, { purpose: "issue_photo", filename: "p.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") });
    await fetch(origin + t.json.url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(file) });
    expect(filesIn()).toHaveLength(1);
    await deleteAccountAsync(gone.id);
    expect(await purgeErased()).toMatchObject({ purged: 1 });
    expect(filesIn()).toEqual([]);
    expect(await (new MediaRepo(await contentDb())).get(t.json.upload_id)).toBeUndefined();
  });

  it("the hook is idempotent, takes no action for unknown pseudonyms, and the erased rows are purged by the hourly purge too", async () => {
    const gone = await mkPerson();
    const m = await photo(gone, "idem");
    expect(await eraseOwners(["no-such-owner"])).toBe(0);
    expect(await eraseOwners([])).toBe(0);
    await deleteAccountAsync(gone.id);
    const repo = new MediaRepo(await contentDb());
    expect(await eraseOwners(["whatever"])).toBe(0);
    expect((await repo.get(m))!.state).toBe("deleted");
    const hourly = await runMediaPurge(new Date(Date.now() + 1000));
    expect(hourly.recovered).toBe(1); // a citizen's file has no recovery window
    expect(filesIn()).toEqual([]);
  });

  it("keeps the row while the content database cannot be reached, and the retry job finishes the same row", async () => {
    const gone = await mkPerson();
    const m = await photo(gone, "down");
    const down = vi.spyOn(MediaRepo.prototype, "eraseOwners").mockRejectedValue(new Error("content database unavailable"));
    const out = await deleteAccountAsync(gone.id);
    expect(out.pending_cross_store).toBe(true); // nothing was reported done while media was skipped
    expect(await pendingErasureCountAsync()).toBe(1);
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 0, failed: 1 });
    const err = (await identityDb().get("SELECT last_error FROM erasure_outbox") as { last_error: string }).last_error;
    expect(err).toMatch(/content database unavailable/);
    const repo = new MediaRepo(await contentDb());
    expect((await repo.get(m))!.owner_id).not.toBe("erased");
    down.mockRestore();

    const job = defaultJobs().find((j) => j.name === "retryErasureOutbox")!;
    await job.run(new Date());
    expect(await pendingErasureCountAsync()).toBe(0);
    expect(await repo.get(m)).toMatchObject({ owner_id: "erased", state: "deleted" });
    expect((await drainErasureOutboxAsync()).done).toBe(0);
  });

  it("@E2E-414 media erasure and purge write to the log in use when the audit writer is switched", async () => {
    const gone = await mkPerson();
    await photo(gone, "cutover");
    const log = SqliteDb.open(":memory:");
    await migrateData(log, auditMigrations());
    const owners = await identityDb().get("SELECT COUNT(*) AS c FROM issue_links WHERE person_id = ?", [gone.id]) as { c: number };
    expect(owners.c).toBeGreaterThan(0);
    try {
      // the upload itself belongs to the media store (not moved yet), so the switch comes after it
      useAuditWriter(log);
      await deleteAccountAsync(gone.id);
      expect(await purgeErased()).toEqual({ purged: 1, failed: 0 });
      const got = (await log.all<{ action: string }>("SELECT action FROM audit_log")).map((r) => r.action);
      expect(got).toEqual(expect.arrayContaining(["media.erased", "media.purge", "account.delete"]));
    } finally { useAuditWriter(null); await log.close(); }
  });

  it("the purge job is registered and runs", async () => {
    const job = defaultJobs().find((j) => j.name === "mediaErasedPurge")!;
    expect(job).toBeDefined();
    expect(await job.run(new Date())).toEqual({ purged: 0, failed: 0, ownerRemoved: { purged: 0, held: 0, failed: 0 } });
  });
});
