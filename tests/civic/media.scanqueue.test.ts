import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimulatedScanner, SIM_INFECTED_MARKER } from "../../server/civic/media/scannerSim";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { setMediaScanner, type MediaScanner, type ScanVerdict } from "../../server/civic/issues/media";
import { contentDb, setContentDb } from "../../server/media/db";
import { MediaRepo, ScanQueueRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { kickScanQueue, retryDelayMs, runScanQueue, scanQueueIdle } from "../../server/media/scanQueue";
import { completeUpload, createUpload, quarantineKey, receiveUpload, setObjectStore, objectStore, type Actor } from "../../server/media/service";
import { mkPerson } from "./notify/helpers";

/**
 * The scan queue (S-306): states, retries, fail closed, and an upload request that does not wait for the scan. The scanner is the SIMULATED one
 * (scannerSim.ts: a marker string stands in for a virus). No real scanner is involved; a file is "infected" only because it carries the marker.
 */
let server: Server, base = "", root = "";
const saved = { ...process.env };
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => {
  resetDbForTests(); migrate();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-scanq-"));
  Object.assign(process.env, { MEDIA_UPLOADS_ENABLED: "1", MEDIA_SCAN_QUEUE: "1", MEDIA_STORE_DIR: root });
  setObjectStore(null);
});
afterEach(async () => { await scanQueueIdle(); setMediaScanner(null); (await contentDb()).close(); setContentDb(null); setObjectStore(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const M = "/api/v1/civic/media";
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("scan-" + tag), Buffer.from([0xff, 0xd9])]);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const actor = (id: string): Actor => ({ id, isAdmin: false, isReviewer: false });

/** A person's upload that has arrived in quarantine but is not completed. `declared` lets a test declare a different hash than the file has. */
async function arrived(tag: string, declared?: Buffer) {
  const p = await mkPerson();
  const file = jpeg(tag);
  const t = await createUpload(actor(p.id), { purpose: "issue_photo", filename: "a.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: sha(declared ?? file) });
  const u = new URL(t.url, "http://x");
  await receiveUpload({ key: u.searchParams.get("key")!, method: "PUT", exp: Number(u.searchParams.get("exp")), size: file.length, type: "image/jpeg" }, file, "image/jpeg");
  return { person: p, id: t.upload_id, token: p.token };
}
const media = async (id: string) => (await new MediaRepo(await contentDb()).get(id))!;
const scan = async (id: string) => (await new ScanQueueRepo(await contentDb()).get(id))!;
const quarantined = async (id: string) => !!(await objectStore().head(quarantineKey(id)));
const view = async (token: string, id: string) => (await (await fetch(`${base}${M}/${id}`, { headers: { authorization: "Bearer " + token } })).json()) as { state: string; reason: string | null };
const content = async (token: string, id: string) => (await fetch(`${base}${M}/${id}/content`, { headers: { authorization: "Bearer " + token } })).status;
const T0 = new Date("2026-06-01T10:00:00Z");
const after = (ms: number) => new Date(T0.getTime() + ms);

describe("the scan queue has its own states and moves a file to ready only through clean (S-306) @E2E-528", () => {
  it("completing queues the file (scanning, scan pending); one run scans it: scan clean, file ready, readable", async () => {
    const sim = new SimulatedScanner(); setMediaScanner(sim);
    const u = await arrived("fine");
    expect(await completeUpload(u.person.id, u.id, T0)).toEqual({ media_id: u.id, state: "scanning" });
    expect([(await media(u.id)).state, (await scan(u.id)).state, sim.scanned]).toEqual(["scanning", "pending", 0]);
    expect(await content(u.token, u.id)).toBe(404); // nothing is readable while it waits
    expect(await runScanQueue(T0)).toMatchObject({ claimed: 1, clean: 1, infected: 0, failed: 0 });
    expect([(await media(u.id)).state, (await scan(u.id)).state, sim.scanned]).toEqual(["ready", "clean", 1]);
    expect(await content(u.token, u.id)).toBe(200);
    expect(await quarantined(u.id)).toBe(false);
    expect(await runScanQueue(T0)).toMatchObject({ claimed: 0 }); // a clean row is not scanned again
  });

  it("a file carrying the simulator's marker ends infected: rejected with its reason, the quarantine copy removed, never readable", async () => {
    setMediaScanner(new SimulatedScanner());
    const u = await arrived(SIM_INFECTED_MARKER);
    await completeUpload(u.person.id, u.id, T0);
    expect(await runScanQueue(T0)).toMatchObject({ claimed: 1, infected: 1, clean: 0 });
    expect([(await media(u.id)).state, (await media(u.id)).reject_reason, (await scan(u.id)).state]).toEqual(["rejected", "scan_rejected", "infected"]);
    expect(await quarantined(u.id)).toBe(false);
    expect(await content(u.token, u.id)).toBe(404);
    expect(await view(u.token, u.id)).toMatchObject({ state: "rejected", reason: "scan_rejected" });
  });

  it("a file that is not what was declared ends failed (not infected), and is also never readable", async () => {
    setMediaScanner(new SimulatedScanner());
    const u = await arrived("other", jpeg("declared-something-else"));
    await completeUpload(u.person.id, u.id, T0);
    expect(await runScanQueue(T0)).toMatchObject({ failed: 1, infected: 0 });
    expect([(await media(u.id)).state, (await media(u.id)).reject_reason, (await scan(u.id)).state, (await scan(u.id)).last_error]).toEqual(["rejected", "hash_mismatch", "failed", "hash_mismatch"]);
    expect(await content(u.token, u.id)).toBe(404);
  });

  it("two runs at once never scan the same file twice, and a claim left by a dead server is taken over", async () => {
    const sim = new SimulatedScanner(); setMediaScanner(sim);
    const u = await arrived("once");
    await completeUpload(u.person.id, u.id, T0);
    const [a, b] = await Promise.all([runScanQueue(T0), runScanQueue(T0)]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(sim.scanned).toBe(1);
    const q = new ScanQueueRepo(await contentDb());
    const v = await arrived("stale");
    await completeUpload(v.person.id, v.id, T0);
    expect(await q.claim(v.id, T0.toISOString(), new Date(T0.getTime() - 900_000).toISOString())).toBe(true); // a run claimed it and died
    expect(await runScanQueue(after(60_000))).toMatchObject({ claimed: 0 }); // 1 minute later: still presumed to be running
    expect(await runScanQueue(after(16 * 60_000))).toMatchObject({ claimed: 1, clean: 1 }); // 16 minutes later: taken over
  });
});

describe("a scan that cannot be done is retried with a limit and then fails closed (S-306) @E2E-529", () => {
  it("scanner down: retried after 1, 2, 4, 8 minutes, hidden throughout, and failed (rejected) after the fifth try", async () => {
    const sim = new SimulatedScanner(); sim.mode = "down"; setMediaScanner(sim);
    const u = await arrived("down");
    await completeUpload(u.person.id, u.id, T0);
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([60_000, 120_000, 240_000, 480_000]);
    let at = 0;
    for (const wait of [60_000, 120_000, 240_000, 480_000]) {
      expect(await runScanQueue(after(at))).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
      expect(await runScanQueue(after(at + wait - 1))).toMatchObject({ claimed: 0 }); // not before its time
      expect([(await media(u.id)).state, (await scan(u.id)).state, await content(u.token, u.id)]).toEqual(["scanning", "pending", 404]);
      at += wait;
    }
    expect(await runScanQueue(after(at))).toMatchObject({ claimed: 1, failed: 1, retried: 0 }); // the fifth try
    expect([(await media(u.id)).state, (await media(u.id)).reject_reason, (await scan(u.id)).state, (await scan(u.id)).last_error, (await scan(u.id)).attempts]).toEqual(["rejected", "scan_failed", "failed", "scanner_unavailable", 5]);
    expect(await content(u.token, u.id)).toBe(404);
    expect(await view(u.token, u.id)).toMatchObject({ state: "rejected", reason: "scan_failed" });
    expect(sim.scanned).toBe(0); // the scanner never said yes
    sim.mode = "normal";
    expect(await runScanQueue(after(at + 3_600_000))).toMatchObject({ claimed: 0 }); // a failed upload is not scanned again; the owner uploads anew
  });

  it("the scanner comes back before the limit: the file is scanned, and only then ready", async () => {
    const sim = new SimulatedScanner(); sim.mode = "down"; setMediaScanner(sim);
    const u = await arrived("late");
    await completeUpload(u.person.id, u.id, T0);
    await runScanQueue(T0);
    expect(await content(u.token, u.id)).toBe(404);
    sim.mode = "normal";
    expect(await runScanQueue(after(60_000))).toMatchObject({ clean: 1 });
    expect([(await media(u.id)).state, (await scan(u.id)).attempts, await content(u.token, u.id)]).toEqual(["ready", 2, 200]);
  });

  it("a scanner that throws something odd, or answers nothing sensible, is also no verdict: retried, never ready; the limit is MEDIA_SCAN_MAX_ATTEMPTS", async () => {
    process.env.MEDIA_SCAN_MAX_ATTEMPTS = "2";
    const odd: MediaScanner = { name: "odd", scan: () => { throw new TypeError("boom"); } };
    setMediaScanner(odd);
    const u = await arrived("odd");
    await completeUpload(u.person.id, u.id, T0);
    expect(await runScanQueue(T0)).toMatchObject({ retried: 1 });
    expect(await runScanQueue(after(60_000))).toMatchObject({ failed: 1 });
    expect([(await media(u.id)).state, (await scan(u.id)).attempts, (await scan(u.id)).last_error]).toEqual(["rejected", 2, "scanner_unavailable"]);
  });
});

describe("the upload request does not wait for the scan (S-306) @E2E-530", () => {
  it("the complete request answers 202 while the scanner is still working; the file shows only after the scan passes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    const slow: MediaScanner = { name: "slow-simulated", scan: async (): Promise<ScanVerdict> => { started++; await gate; return { ok: true }; } };
    setMediaScanner(slow);
    const u = await arrived("slow");
    const t0 = Date.now();
    const res = await fetch(`${base}${M}/uploads/${u.id}/complete`, { method: "POST", headers: { authorization: "Bearer " + u.token } });
    expect([res.status, await res.json()]).toEqual([202, { media_id: u.id, state: "scanning" }]);
    expect(Date.now() - t0).toBeLessThan(3000);
    for (let i = 0; i < 100 && started === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(1); // the scan has begun, and is stuck: the request has already been answered
    expect([(await view(u.token, u.id)).state, await content(u.token, u.id)]).toEqual(["scanning", 404]);
    release();
    await scanQueueIdle();
    expect([(await view(u.token, u.id)).state, await content(u.token, u.id)]).toEqual(["ready", 200]);
  });

  it("without MEDIA_SCAN_QUEUE the request still scans inside itself and answers 200 ready, as before", async () => {
    delete process.env.MEDIA_SCAN_QUEUE;
    setMediaScanner(new SimulatedScanner());
    const u = await arrived("inline");
    const res = await fetch(`${base}${M}/uploads/${u.id}/complete`, { method: "POST", headers: { authorization: "Bearer " + u.token } });
    expect([res.status, await res.json()]).toEqual([200, { media_id: u.id, state: "ready" }]);
    kickScanQueue(); // nothing queued: harmless
  });
});
