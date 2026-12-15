import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import v8 from "node:v8";
import vm from "node:vm";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { videocastRouter } from "../../server/civic/videocast";
import { contentDb, setContentDb } from "../../server/media/db";
import { LocalObjectStore } from "../../server/media/objectStore";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { setObjectStore } from "../../server/media/service";
import { mkAdmin, type Admin } from "./notify/helpers";

/**
 * Range requests read only the bytes asked for (S-303, wave 8 D3). Local store here (@E2E-522, @E2E-524, @E2E-525); the S3 store is in
 * tests/media/range.minio.test.ts (@E2E-523). The files are invented: a counted pattern, not a video.
 */
let server: Server, base = "", root = "";
const saved = { ...process.env };
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/civic/videocast", videocastRouter);
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => {
  resetDbForTests(); migrate();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-range-"));
  Object.assign(process.env, { MEDIA_UPLOADS_ENABLED: "1", MEDIA_STORE_DIR: root, MEDIA_VIDEO_HOSTS: "media.example.org", CIVIC_TOTP_WINDOW: "20" });
  setObjectStore(null);
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); setObjectStore(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const M = "/api/v1/civic/media", V = "/api/v1/civic/videocast";
async function call(who: Admin | null, method: string, url: string, body?: unknown) {
  const r = await fetch(base + url, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { authorization: "Bearer " + who.token, ...(method === "GET" ? {} : { "x-totp-code": who.code() }) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  return { status: r.status, json: t && r.headers.get("content-type")?.includes("json") ? JSON.parse(t) : {}, text: t, headers: r.headers };
}

/** A public-purpose file placed straight into the store with its ready row: the plain content route serves it without a session. */
async function plant(bytes: Buffer | number): Promise<{ id: string; key: string; url: string }> {
  const id = crypto.randomBytes(16).toString("hex");
  const key = `public/${"0".repeat(64)}-${id}.jpg`;
  const file = path.join(root, ...key.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (typeof bytes === "number") { fs.closeSync(fs.openSync(file, "w")); fs.truncateSync(file, bytes); } else fs.writeFileSync(file, bytes);
  const size = typeof bytes === "number" ? bytes : bytes.length;
  const now = new Date().toISOString();
  await new MediaRepo(await contentDb()).insertMigrated({ id, owner_id: "x", purpose: "public_photo", content_type: "image/jpeg", size_bytes: size, sha256: "1".repeat(64), owner_item: null, object_key: key, created_at: now, completed_at: now, retention_until: null, source_ref: "test:" + id });
  return { id, key, url: `${M}/${id}/content` };
}
/** Byte n of the invented file is n mod 251: any slice can be checked without keeping the file. */
const pattern = (from: number, to: number): Buffer => { const b = Buffer.alloc(to - from + 1); for (let i = 0; i < b.length; i++) b[i] = (from + i) % 251; return b; };
/** Garbage collection on demand, so the figures are memory that is still held and not garbage nobody has swept yet. */
v8.setFlagsFromString("--expose-gc");
const collect: () => void = vm.runInNewContext("gc") as () => void;
const get = (url: string, range?: string) => fetch(base + url, { headers: range ? { range } : {} });

describe("local store: a range reads only the bytes asked for (S-303) @E2E-522", () => {
  it("opens the file at the offset: LocalObjectStore.getRange gives exactly those bytes and null for a missing file", async () => {
    const store = new LocalObjectStore(root, "secret");
    await store.put("public/a.bin", pattern(0, 999));
    const chunks: Buffer[] = [];
    for await (const c of (await store.getRange("public/a.bin", 10, 19))!) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks)).toEqual(pattern(10, 19));
    expect(await store.getRange("public/none.bin", 0, 1)).toBeNull();
  });

  it("the content route answers 206 with the right bytes, a suffix range, an open end and a one-byte range, and 200 with the whole file when there is no Range", async () => {
    const p = await plant(pattern(0, 4999));
    const a = await get(p.url, "bytes=100-199");
    expect([a.status, a.headers.get("content-range"), a.headers.get("content-length"), a.headers.get("accept-ranges")]).toEqual([206, "bytes 100-199/5000", "100", "bytes"]);
    expect(Buffer.from(await a.arrayBuffer())).toEqual(pattern(100, 199));
    const suffix = await get(p.url, "bytes=-50");
    expect([suffix.status, suffix.headers.get("content-range")]).toEqual([206, "bytes 4950-4999/5000"]);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(pattern(4950, 4999));
    const open = await get(p.url, "bytes=4990-");
    expect(Buffer.from(await open.arrayBuffer())).toEqual(pattern(4990, 4999));
    const past = await get(p.url, "bytes=4000-999999"); // an end past the file is cut to the file
    expect([past.status, past.headers.get("content-range")]).toEqual([206, "bytes 4000-4999/5000"]);
    expect(Buffer.from(await (await get(p.url, "bytes=0-0")).arrayBuffer())).toEqual(pattern(0, 0));
  });

  it("the video play route streams ranges of a live video's file", async () => {
    // A live stored video is built by media.video.test.ts; here the file route is the same code, reached with the signed address of a planted video.
    const { liveVideo } = await import("./media.range.helpers");
    const v = await liveVideo(base, call, 90);
    const part = await get(v.mediaUrl, "bytes=2-9");
    expect([part.status, part.headers.get("content-range")]).toEqual([206, `bytes 2-9/${v.bytes.length}`]);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(v.bytes.subarray(2, 10));
  });
});

describe("a large file is served in ranges and whole without being loaded (S-303) @E2E-524", () => {
  /** Memory the process holds for data: the JS heap plus buffers. A file read whole would add its full size here. */
  const held = (): number => { collect(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
  const SIZE = 200 * 1024 * 1024; // an invented 200 MB file, created sparse: it costs no real disk
  const BOUND = 48 * 1024 * 1024; // growth allowed while serving it: a few stream buffers, a quarter of the file at most

  it("serves a 64 KB slice from the middle, then the whole 200 MB file, with memory growth under the stated bound", async () => {
    const p = await plant(SIZE);
    await get(p.url, "bytes=0-1").then((r) => r.arrayBuffer()); // warm up
    const before = held();
    let peak = before;
    const slice = await get(p.url, "bytes=100000000-100065535");
    expect([slice.status, slice.headers.get("content-length")]).toEqual([206, "65536"]);
    expect((await slice.arrayBuffer()).byteLength).toBe(65536);
    peak = Math.max(peak, held());
    const whole = await get(p.url);
    expect([whole.status, whole.headers.get("content-length")]).toEqual([200, String(SIZE)]);
    let seen = 0, chunks = 0;
    const reader = whole.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.length;
      if (++chunks % 64 === 0) peak = Math.max(peak, held());
    }
    expect(seen).toBe(SIZE);
    console.log(`[E2E-524] file ${SIZE / 1048576} MB; heap+buffers before ${(before / 1048576).toFixed(1)} MB, peak ${(peak / 1048576).toFixed(1)} MB, growth ${((peak - before) / 1048576).toFixed(1)} MB (bound ${BOUND / 1048576} MB)`);
    expect(peak - before).toBeLessThan(BOUND);
  }, 120_000);
});

describe("bad ranges and plain requests (S-303) @E2E-525", () => {
  it("answers 416 with the size for a start past the end, a reversed range, a zero-length suffix, and still answers a malformed header with the whole file", async () => {
    const p = await plant(pattern(0, 999));
    for (const bad of ["bytes=1000-1999", "bytes=5000-", "bytes=500-100", "bytes=-0"]) {
      const r = await get(p.url, bad);
      expect([bad, r.status, r.headers.get("content-range")]).toEqual([bad, 416, "bytes */1000"]);
      await r.arrayBuffer();
    }
    const odd = await get(p.url, "pages=1-2"); // not a bytes range: ignored, as the standard says
    expect([odd.status, (await odd.arrayBuffer()).byteLength]).toEqual([200, 1000]);
  });

  it("a request without Range is unchanged: 200, the whole file, the media headers, and a 304 for a copy that is current", async () => {
    const p = await plant(pattern(0, 999));
    const r = await get(p.url);
    expect([r.status, r.headers.get("content-type"), r.headers.get("content-length"), r.headers.get("accept-ranges"), r.headers.get("x-content-type-options"), r.headers.get("cache-control")]).toEqual([200, "image/jpeg", "1000", "bytes", "nosniff", "public, max-age=300"]);
    expect(Buffer.from(await r.arrayBuffer())).toEqual(pattern(0, 999));
    const etag = r.headers.get("etag")!;
    expect(etag).toBe(`"${"1".repeat(64)}"`);
    const again = await fetch(base + p.url, { headers: { "if-none-match": etag } });
    expect([again.status, (await again.arrayBuffer()).byteLength]).toEqual([304, 0]);
  });

  it("a stored file that has gone missing answers 404 cleanly, and a video route answers nothing when serving is off (the default)", async () => {
    const p = await plant(pattern(0, 99));
    fs.rmSync(path.join(root, ...p.key.split("/")));
    const gone = await get(p.url, "bytes=0-9");
    expect([gone.status, (await gone.json()).code]).toEqual([404, "not_found"]);
    expect((await call(null, "GET", `${M}/play/0-0/${crypto.randomUUID()}/original`)).status).toBe(404); // MEDIA_VIDEO_SERVING is unset: the route does not exist
    expect(process.env.MEDIA_VIDEO_SERVING).toBeUndefined();
    void V;
  });
});
