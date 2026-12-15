import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { contentDb, setContentDb } from "../../server/media/db";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { S3ObjectStore, s3ConfigFromEnv } from "../../server/media/s3Store";
import { setObjectStore } from "../../server/media/service";

/**
 * The S3 store serves ranges by asking the bucket for those bytes only (S-303, wave 8 D3). Skipped unless an S3-compatible server is named, as
 * tests/civic/media.minio.test.ts (MEDIA_TEST_S3_ENDPOINT, MEDIA_TEST_S3_ACCESS_KEY_ID, MEDIA_TEST_S3_SECRET_ACCESS_KEY).
 */
const endpoint = process.env.MEDIA_TEST_S3_ENDPOINT;
const bucket = "pp-range-" + crypto.randomBytes(6).toString("hex");
const env = {
  MEDIA_OBJECT_STORE: "s3", MEDIA_S3_ENDPOINT: endpoint ?? "", MEDIA_S3_BUCKET: bucket, MEDIA_S3_ACCESS_KEY_ID: process.env.MEDIA_TEST_S3_ACCESS_KEY_ID ?? "",
  MEDIA_S3_SECRET_ACCESS_KEY: process.env.MEDIA_TEST_S3_SECRET_ACCESS_KEY ?? "", MEDIA_S3_SSE: process.env.MEDIA_TEST_S3_SSE ?? "", MEDIA_S3_PART_BYTES: String(5 * 1024 * 1024),
};
const saved = { ...process.env };
/** Byte n of the invented object is n mod 251. */
const pattern = (from: number, to: number): Buffer => { const b = Buffer.alloc(to - from + 1); for (let i = 0; i < b.length; i++) b[i] = (from + i) % 251; return b; };
const drain = async (s: AsyncIterable<unknown>): Promise<Buffer> => { const c: Buffer[] = []; for await (const x of s) c.push(x as Buffer); return Buffer.concat(c); };

describe.skipIf(!endpoint)("S3 store: a range reads only the bytes asked for (S-303) @E2E-523", () => {
  let store: S3ObjectStore, server: Server, base = "";
  const SIZE = 12 * 1024 * 1024 + 7; // larger than one part, so the object was stored by a multipart upload
  const KEY = "public/" + "0".repeat(64) + "-" + "a".repeat(32) + ".jpg";

  beforeAll(async () => {
    store = new S3ObjectStore(s3ConfigFromEnv(env).config!);
    await store.createBucket();
    await store.put(KEY, pattern(0, SIZE - 1), { contentType: "image/jpeg" });
    const app = express();
    app.use("/api/v1/civic/media", createMediaStoreRouter());
    server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { server?.close(); if (store) await store.delete(KEY); });
  beforeEach(() => { resetDbForTests(); migrate(); Object.assign(process.env, env, { MEDIA_UPLOADS_ENABLED: "1" }); setObjectStore(null); });
  afterEach(async () => { vi.restoreAllMocks(); (await contentDb()).close(); setContentDb(null); setObjectStore(null); process.env = { ...saved }; });

  it("sends a Range request to the bucket and gets back exactly those bytes, whole-object reads never happening", async () => {
    const real = globalThis.fetch;
    const asked: { method: string; range: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const h = new Headers((init as RequestInit | undefined)?.headers);
      asked.push({ method: String((init as RequestInit | undefined)?.method ?? "GET"), range: h.get("range") });
      return real(input as string, init);
    });
    const a = await drain((await store.getRange(KEY, 5_000_000, 5_000_999))!);
    expect(a).toEqual(pattern(5_000_000, 5_000_999));
    const tail = await drain((await store.getRange(KEY, SIZE - 10, SIZE - 1))!);
    expect(tail).toEqual(pattern(SIZE - 10, SIZE - 1));
    expect(asked).toEqual([{ method: "GET", range: "bytes=5000000-5000999" }, { method: "GET", range: `bytes=${SIZE - 10}-${SIZE - 1}` }]);
    expect(await store.getRange("public/" + "0".repeat(64) + "-" + "b".repeat(32) + ".jpg", 0, 9)).toBeNull();
  });

  it("serves a range through the content route from the bucket: 206 with the right bytes, 416 for a bad one, 200 and the whole size without Range", async () => {
    const id = "a".repeat(32), now = new Date().toISOString();
    await new MediaRepo(await contentDb()).insertMigrated({ id, owner_id: "x", purpose: "public_photo", content_type: "image/jpeg", size_bytes: SIZE, sha256: "1".repeat(64), owner_item: null, object_key: KEY, created_at: now, completed_at: now, retention_until: null, source_ref: "test:" + id });
    const url = `${base}/api/v1/civic/media/${id}/content`;
    const part = await fetch(url, { headers: { range: "bytes=6291456-6291711" } });
    expect([part.status, part.headers.get("content-range"), part.headers.get("content-length")]).toEqual([206, `bytes 6291456-6291711/${SIZE}`, "256"]);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(pattern(6291456, 6291711));
    const bad = await fetch(url, { headers: { range: `bytes=${SIZE}-` } });
    expect([bad.status, bad.headers.get("content-range")]).toEqual([416, `bytes */${SIZE}`]);
    await bad.arrayBuffer();
    const whole = await fetch(url);
    expect([whole.status, whole.headers.get("content-length")]).toEqual([200, String(SIZE)]);
    expect(crypto.createHash("sha256").update(Buffer.from(await whole.arrayBuffer())).digest("hex")).toBe(crypto.createHash("sha256").update(pattern(0, SIZE - 1)).digest("hex"));
  });
});
