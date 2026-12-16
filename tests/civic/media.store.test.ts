import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { pseudonymsOfAsync } from "../../server/civic/core/pseudonyms";
import { HeuristicScanner, setMediaScanner } from "../../server/civic/issues/media";
import { mediaRouter } from "../../server/civic/mediahub";
import { contentDb, setContentDb } from "../../server/media/db";
import { LocalObjectStore } from "../../server/media/objectStore";
import { cleanContent, contentMatches, stripWebp } from "../../server/media/purposes";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter, mediaProductionProblems } from "../../server/media/router";
import { scanContent } from "../../server/media/scan";
import { createUpload, objectStore } from "../../server/media/service";
import { mkPerson } from "./notify/helpers";

/** Two-step uploads (S-258) over HTTP with the local-folder store. All files are made up here. */
let server: Server;
let origin = "";
let base = "";
let dir = "";
const saved = { ...process.env };

beforeAll(async () => {
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  const app = express();
  app.use("/api/v1/civic/media", mediaRouter); // the media hub is mounted first, as in createCivicRouter
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  app.use("/api/v1/civic/media", (_req, res) => { res.status(404).json({ error: "fell through" }); });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = origin + "/api/v1/civic/media";
});
afterAll(() => { server.close(); process.env = saved; });
beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-media-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
});
afterEach(async () => { setMediaScanner(null); (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); });

const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const SECRET = "GPS-SAMPLE-17.1234";
/** A tiny made-up JPEG with a pretend EXIF block. */
const jpeg = (tail = ""): Buffer => Buffer.concat([
  Buffer.from([0xff, 0xd8]), seg(0xe1, Buffer.from("Exif\0\0" + SECRET)), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])),
  seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-data" + tail), Buffer.from([0xff, 0xd9]),
]);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const ask = (file: Buffer, o: Record<string, unknown> = {}) => ({ purpose: "issue_photo", filename: "street.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: sha(file), ...o });

async function call(method: string, url: string, token?: string, body?: unknown) {
  const r = await fetch(url.startsWith("/api") ? origin + url : base + url, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: "Bearer " + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, headers: r.headers, buf, json: type.includes("json") ? JSON.parse(buf.toString("utf8")) : {} };
}
const put = async (url: string, file: Buffer, type = "image/jpeg") => {
  const r = await fetch(origin + url, { method: "PUT", headers: { "content-type": type }, body: new Uint8Array(file) });
  return { status: r.status, json: await r.json() };
};
async function ticket(token: string, file: Buffer, o: Record<string, unknown> = {}) {
  const t = await call("POST", "/uploads", token, ask(file, o));
  expect(t.status, JSON.stringify(t.json)).toBe(201);
  return t.json as { upload_id: string; url: string; headers: Record<string, string>; expires_at: string; method: string };
}
const complete = (token: string, id: string) => call("POST", `/uploads/${id}/complete`, token);
async function upload(token: string, file: Buffer, o: Record<string, unknown> = {}) {
  const t = await ticket(token, file, o);
  expect((await put(t.url, file, t.headers["content-type"])).status).toBe(200);
  const c = await complete(token, t.upload_id);
  expect(c.status, JSON.stringify(c.json)).toBe(200);
  return t.upload_id;
}
const filesUnder = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(d, e.name)) : [path.join(d, e.name)])).filter((f) => !f.endsWith(".gitignore"));

describe("two-step media uploads (S-258) @E2E-395", () => {
  it("a member uploads a photo: metadata removed, encrypted on disk, readable by the owner only, and linked for erasure", async () => {
    const me = await mkPerson(), other = await mkPerson(), admin = await mkPerson();
    await grantRoleAsync("system", admin.id, "admin");
    const file = jpeg();
    const t = await ticket(me.token, file);
    expect(t.method).toBe("PUT");
    expect(Date.parse(t.expires_at) - Date.now()).toBeLessThanOrEqual(600_000);
    expect((await put(t.url, file)).status).toBe(200);
    // Waiting for completion: encrypted already, and not readable by anyone.
    for (const f of filesUnder(dir)) expect(fs.readFileSync(f).includes("scan-data")).toBe(false);
    expect((await call("GET", `/${t.upload_id}/content`, me.token)).status).toBe(404);
    expect((await call("GET", `/${t.upload_id}`, me.token)).json).toMatchObject({ state: "pending", url: null });
    expect((await complete(me.token, t.upload_id)).json).toEqual({ media_id: t.upload_id, state: "ready" });

    const mine = await call("GET", `/${t.upload_id}/content`, me.token);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("image/jpeg");
    expect(mine.headers.get("cache-control")).toBe("private, no-store");
    expect(mine.buf.includes(SECRET)).toBe(false);
    expect(mine.buf.includes("scan-data")).toBe(true);
    const stored = filesUnder(dir);
    expect(stored.map((f) => path.relative(dir, f).replace(/\\/g, "/"))).toEqual([`private/${t.upload_id}`]);
    expect(fs.readFileSync(stored[0]).includes("scan-data")).toBe(false);

    const meta = await call("GET", `/${t.upload_id}`, me.token);
    expect(meta.json).toMatchObject({ id: t.upload_id, purpose: "issue_photo", state: "ready", content_type: "image/jpeg", size_bytes: mine.buf.length, url: null, variants: [] });
    expect((await call("GET", `/${t.upload_id}/content`)).status).toBe(401);
    expect((await call("GET", `/${t.upload_id}/content`, other.token)).status).toBe(403);
    expect((await call("GET", `/${t.upload_id}/content`, admin.token)).status).toBe(403);
    expect((await call("GET", `/${t.upload_id}`, other.token)).status).toBe(404);
    const row = (await new MediaRepo(await contentDb()).get(t.upload_id))!;
    expect(row.owner_id).not.toContain(me.id);
    expect(await pseudonymsOfAsync(me.id)).toContain(row.owner_id);
    expect(Date.parse(row.retention_until!) - Date.parse(row.completed_at!)).toBe(180 * 86_400_000);
  });

  it("refuses a bad request: purpose, role, type, size, hash format, owner item, daily limit, no session", async () => {
    const me = await mkPerson();
    const file = jpeg();
    const post = (o: Record<string, unknown>) => call("POST", "/uploads", me.token, ask(file, o));
    expect((await call("POST", "/uploads", undefined, ask(file))).status).toBe(401);
    expect((await post({ purpose: "anything" })).json.code).toBe("invalid_purpose");
    for (const purpose of ["video", "video_poster", "source_logo", "public_photo"]) expect((await post({ purpose })).status).toBe(403);
    expect((await post({ content_type: "image/gif" })).json.code).toBe("type_not_allowed");
    expect((await post({ content_type: "image/heic" })).json).toMatchObject({ code: "convert_on_client", convert_to: "image/jpeg" });
    expect((await post({ size_bytes: 0 })).json.code).toBe("invalid_size");
    const big = await post({ size_bytes: 8 * 1024 * 1024 + 1 });
    expect([big.status, big.json.code, big.json.max_bytes]).toEqual([413, "too_large", 8 * 1024 * 1024]);
    expect((await post({ sha256: "A".repeat(64) })).json.code).toBe("invalid_sha256");
    expect((await post({ filename: "x".repeat(201) })).json.code).toBe("invalid_filename");
    expect((await post({ owner_item: "abc" })).json.code).toBe("owner_item_not_supported");
    process.env.MEDIA_UPLOADS_PER_DAY = "1";
    try {
      expect((await post({})).status).toBe(201);
      expect((await post({})).status).toBe(429);
    } finally { delete process.env.MEDIA_UPLOADS_PER_DAY; }
  });

  it("refuses a bad upload: changed signature, wrong type or size, a second use, an expired URL", async () => {
    const me = await mkPerson();
    const file = jpeg();
    const t = await ticket(me.token, file);
    expect((await put(t.url.replace(/size=\d+/, "size=999999"), file)).json.code).toBe("bad_signature");
    expect((await put(t.url, file, "image/png")).json.code).toBe("type_mismatch");
    expect((await put(t.url, jpeg("longer"))).status).toBe(413);
    expect((await put(t.url, file.subarray(0, file.length - 1))).json.code).toBe("size_mismatch");
    expect((await complete(me.token, t.upload_id)).json.code).toBe("not_uploaded");
    expect((await put(t.url, file)).status).toBe(200);
    expect((await put(t.url, file)).json.code).toBe("upload_url_used");
    const old = await createUpload({ id: me.id, isAdmin: false, isReviewer: false }, ask(file), new Date(Date.now() - 11 * 60_000));
    const late = await put(old.url, file);
    expect([late.status, late.json.code]).toEqual([403, "upload_url_expired"]);
    // The upload link is not a download link.
    expect((await fetch(origin + t.url)).status).toBe(403);
  });

  it("refuses at completion: another person, a different file, the wrong content, a file the scan rejects; nothing stays readable", async () => {
    const me = await mkPerson(), other = await mkPerson();
    const file = jpeg();
    const attempt = async (declared: Buffer, sent: Buffer) => {
      const t = await ticket(me.token, declared, { size_bytes: sent.length });
      expect((await put(t.url, sent)).status).toBe(200);
      expect((await complete(other.token, t.upload_id)).status).toBe(404);
      const c = await complete(me.token, t.upload_id);
      expect((await call("GET", `/${t.upload_id}/content`, me.token)).status).toBe(404);
      expect((await call("GET", `/${t.upload_id}`, me.token)).json.state).toBe("rejected");
      expect((await complete(me.token, t.upload_id)).json.code).toBe("already_completed");
      return [c.status, c.json.code];
    };
    expect(await attempt(file, jpeg("x").subarray(0, file.length))).toEqual([422, "hash_mismatch"]);
    const text = Buffer.from("this is not a picture at all");
    expect(await attempt(text, text)).toEqual([422, "type_mismatch"]);
    const script = jpeg("<script>alert(1)</script>");
    expect(await attempt(script, script)).toEqual([422, "scan_rejected"]);
    expect(filesUnder(dir)).toEqual([]);
  });

  it("a scanner that is down fails closed and the same upload can be completed later", async () => {
    const me = await mkPerson();
    const file = jpeg();
    const t = await ticket(me.token, file);
    await put(t.url, file);
    setMediaScanner({ name: "down", scan: () => { throw new Error("no scanner"); } });
    expect((await complete(me.token, t.upload_id)).status).toBe(503);
    expect((await call("GET", `/${t.upload_id}/content`, me.token)).status).toBe(404);
    setMediaScanner(null);
    expect((await complete(me.token, t.upload_id)).status).toBe(200);
  });

  it("published material is readable without a session once ready; the owner or an administrator can take an object down", async () => {
    const admin = await mkPerson(), me = await mkPerson(), other = await mkPerson();
    await grantRoleAsync("system", admin.id, "admin");
    const logo = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\x1a\n", "latin1"), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(17), Buffer.from([0, 0, 0, 0]), Buffer.from("IEND"), Buffer.alloc(4)]);
    const id = await upload(admin.token, logo, { purpose: "source_logo", content_type: "image/png", filename: "logo.png" });
    const pub = await call("GET", `/${id}/content`);
    expect(pub.status).toBe(200);
    expect(pub.headers.get("cache-control")).toBe("public, max-age=300");
    expect((await call("GET", `/${id}`, other.token)).json.url).toMatch(/^\/api\/v1\/civic\/media\/blob\?key=public%2F[0-9a-f]{64}-/);
    expect((await call("DELETE", `/${id}`, other.token)).status).toBe(404);
    expect((await call("DELETE", `/${id}`, admin.token)).status).toBe(204);
    expect((await call("GET", `/${id}/content`)).status).toBe(404);

    const mine = await upload(me.token, jpeg());
    expect((await call("DELETE", `/${mine}`, me.token)).status).toBe(204);
    expect((await call("DELETE", `/${mine}`, me.token)).status).toBe(404);
    expect((await call("GET", `/${mine}/content`, me.token)).status).toBe(404);
  });

  it("when uploads are off every route passes through, and the ids never capture other paths under /media", async () => {
    const me = await mkPerson();
    for (const p of ["/nothing-here", "/ABC/content"]) expect((await call("GET", p, me.token)).json.error).toBe("fell through");
    // /videos is the media hub's own v2 read (S-270): the store router must leave it to the hub, which answers with its list
    const videos = await call("GET", "/videos", me.token);
    expect(videos.status).toBe(200);
    expect(Array.isArray(videos.json.items)).toBe(true);
    process.env.MEDIA_UPLOADS_ENABLED = "0";
    expect((await call("POST", "/uploads", me.token, ask(jpeg()))).json.error).toBe("fell through");
    expect((await call("GET", `/${"a".repeat(32)}`, me.token)).json.error).toBe("fell through");
  });

  it("production refuses to start with the local-folder store while uploads are on", () => {
    expect(mediaProductionProblems()).toEqual([]);
    process.env.CIVIC_ENV = "production";
    try {
      expect(mediaProductionProblems()[0]).toMatch(/local-folder/);
      expect(() => createMediaStoreRouter()).toThrow(/refuses to start/);
      process.env.MEDIA_UPLOADS_ENABLED = "0";
      expect(mediaProductionProblems()).toEqual([]);
    } finally { delete process.env.CIVIC_ENV; }
  });
});

describe("local object store, content checks and scan windows (S-258) @E2E-395", () => {
  it("stores, reads, lists and deletes, and refuses a key that could leave its folder", async () => {
    const s = new LocalObjectStore(dir, "k");
    await s.put("private/a", Buffer.from("one"));
    await s.put("public/b.png", Buffer.from("four"));
    expect(await s.get("private/a")).toEqual(Buffer.from("one"));
    expect((await s.head("public/b.png"))!.size).toBe(4);
    expect((await s.list("public")).map((x) => x.key)).toEqual(["public/b.png"]);
    expect(await s.list("quarantine")).toEqual([]);
    await s.delete("private/a"); await s.delete("private/a");
    expect(await s.get("private/a")).toBeNull();
    expect(await s.head("private/a")).toBeNull();
    for (const k of ["../x", "private/../../x", "/etc/passwd", "private", "private/.hidden"]) await expect(s.put(k, Buffer.from("x"))).rejects.toThrow(/unsafe/);
    const g = await s.presignGet("private/a", { expiresInSeconds: 60, contentType: "image/png", now: new Date(0) });
    const q = Object.fromEntries(new URL(g.url, "http://x").searchParams);
    expect(s.verify("GET", q, new Date(1000)).ok).toBe(true);
    expect(s.verify("PUT", q, new Date(1000))).toEqual({ ok: false, reason: "bad_signature" });
    expect(s.verify("GET", q, new Date(60_000))).toEqual({ ok: false, reason: "expired" });
    expect(new LocalObjectStore(dir, "other").verify("GET", q, new Date(1000)).ok).toBe(false);
    expect(objectStore().kind).toBe("local");
  });

  it("recognises content by its bytes and removes EXIF and XMP from WebP", () => {
    const chunk = (type: string, body: Buffer) => { const h = Buffer.alloc(8); h.write(type, "latin1"); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]); };
    const body = Buffer.concat([chunk("VP8X", Buffer.from([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), chunk("VP8 ", Buffer.from("pixels")), chunk("EXIF", Buffer.from(SECRET + "1")), chunk("XMP ", Buffer.from(SECRET))]);
    const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1"); head.writeUInt32LE(body.length + 4, 4);
    const file = Buffer.concat([head, body]);
    expect(contentMatches(file, "image/webp")).toBe(true);
    const clean = stripWebp(file);
    expect(clean.includes(SECRET)).toBe(false);
    expect(clean.includes("pixels")).toBe(true);
    expect(clean[20]).toBe(0);
    expect(clean.readUInt32LE(4)).toBe(clean.length - 8);
    expect(() => stripWebp(file.subarray(0, 25))).toThrow(/corrupt/);
    const mp4 = Buffer.from("\0\0\0\x18ftypisom0000", "latin1"), mov = Buffer.from("\0\0\0\x14ftypqt  0000", "latin1"), heic = Buffer.from("\0\0\0\x18ftypheic0000", "latin1");
    expect([contentMatches(mp4, "video/mp4"), contentMatches(mov, "video/quicktime"), contentMatches(mov, "video/mp4"), contentMatches(heic, "video/mp4")]).toEqual([true, true, false, false]);
    expect(contentMatches(file, "image/png")).toBe(false);
  });

  it("the heuristic scan looks at every part of a large file", async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 7);
    const scanner = new HeuristicScanner();
    expect(await scanContent(big, "video/mp4", scanner)).toEqual({ ok: true });
    for (const where of [10, 1024 * 1024 - 4, big.length - 40]) {
      const bad = Buffer.from(big);
      bad.write("<script>x", where, "latin1");
      expect(await scanContent(bad, "video/mp4", scanner)).toEqual({ ok: false, reason: "embedded_script" });
    }
    const exe = Buffer.from(big); exe.write("MZ", 0, "latin1");
    expect((await scanContent(exe, "video/mp4", scanner)).ok).toBe(false);
  });
});

describe("upload completion on the shared API helpers (S-265) @E2E-358", () => {
  const completeKeyed = async (token: string, id: string, key?: string) => {
    const r = await fetch(`${base}/uploads/${id}/complete`, { method: "POST", headers: { authorization: "Bearer " + token, ...(key ? { "idempotency-key": key } : {}) } });
    return { status: r.status, json: (await r.json()) as Record<string, any>, replayed: r.headers.get("idempotency-replayed"), rid: r.headers.get("x-request-id") };
  };

  it("a completion retried with its Idempotency-Key gets the first answer; without the key the second completion is refused as before", async () => {
    const me = await mkPerson();
    const file = jpeg("keyed");
    const t = await ticket(me.token, file);
    expect((await put(t.url, file)).status).toBe(200);
    const key = crypto.randomUUID();
    const first = await completeKeyed(me.token, t.upload_id, key);
    expect([first.status, first.json]).toEqual([200, { media_id: t.upload_id, state: "ready" }]);
    const retry = await completeKeyed(me.token, t.upload_id, key);
    expect([retry.status, retry.json, retry.replayed]).toEqual([200, { media_id: t.upload_id, state: "ready" }, "true"]);
    expect(filesUnder(dir)).toHaveLength(1); // the retry stored nothing more
    const plain = await completeKeyed(me.token, t.upload_id);
    expect(plain.status).toBe(409);
    expect(plain.json).toMatchObject({ code: "already_completed", error: "this upload has already been completed", message: "this upload has already been completed" });
    expect(plain.json.request_id).toBe(plain.rid);
  });

  it("simultaneous completions with one key store one file, and another person's key does not replay this person's answer", async () => {
    const me = await mkPerson(), other = await mkPerson();
    const file = jpeg("conc");
    const t = await ticket(me.token, file);
    expect((await put(t.url, file)).status).toBe(200);
    const key = crypto.randomUUID();
    const all = await Promise.all([1, 2, 3].map(() => completeKeyed(me.token, t.upload_id, key)));
    expect(all.every((r) => r.status === 200 || (r.status === 409 && ["idempotency_in_progress", "already_completed"].includes(r.json.code)))).toBe(true);
    expect(all.some((r) => r.status === 200)).toBe(true);
    expect(filesUnder(dir)).toHaveLength(1);
    // the same key from someone else is a different request: the upload is not theirs
    const theirs = await completeKeyed(other.token, t.upload_id, key);
    expect(theirs.status).toBe(404);
    expect(theirs.replayed).toBeNull();
  });

  it("a 4xx refusal is saved with its key like any answer (so a client that retries after the file arrived must use a new key)", async () => {
    const me = await mkPerson();
    const file = jpeg("early");
    const t = await ticket(me.token, file);
    const early = crypto.randomUUID();
    expect((await completeKeyed(me.token, t.upload_id, early)).json.code).toBe("not_uploaded");
    expect((await completeKeyed(me.token, t.upload_id, early)).replayed).toBe("true");
    // a later attempt with a new key succeeds once the file has arrived
    expect((await put(t.url, file)).status).toBe(200);
    expect((await completeKeyed(me.token, t.upload_id, crypto.randomUUID())).status).toBe(200);
  });
});

describe("metadata in MP4 and QuickTime files (S-258) @E2E-395", () => {
  const box = (type: string, ...body: Buffer[]) => { const b = Buffer.concat(body); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, b]); };
  const PLACE = "+17.3850+078.4867/";
  const clip = () => Buffer.concat([
    box("ftyp", Buffer.from("isom\0\0\x02\0isommp41", "latin1")),
    box("moov", box("mvhd", Buffer.alloc(100)), box("udta", box("\xa9xyz", Buffer.from(PLACE))), box("meta", Buffer.from("com.apple.quicktime.location.ISO6709 " + PLACE)),
      box("trak", box("mdia", box("mdhd", Buffer.alloc(24))), box("udta", Buffer.from("owner words")))),
    box("uuid", Buffer.from("<x:xmpmeta>" + PLACE)),
    box("mdat", Buffer.from("sound-and-picture")),
  ]);

  it("zeroes the location, XMP and owner boxes without moving a byte, for every MP4 type", () => {
    for (const mime of ["video/mp4", "audio/mp4", "video/quicktime"]) {
      const file = clip(), out = cleanContent(file, mime);
      expect(out.length).toBe(file.length);
      expect(out.toString("latin1")).not.toMatch(/17\.3850|owner words|xmpmeta/);
      expect(out.indexOf("mdat")).toBe(file.indexOf("mdat"));
      expect(out.subarray(out.indexOf("mdat"))).toEqual(file.subarray(file.indexOf("mdat")));
      expect(out.indexOf("mdhd")).toBeGreaterThan(0);
      expect(file.toString("latin1")).toContain(PLACE); // the input is not changed
    }
  });

  it("handles a 64-bit size, a box that runs to the end and a closing run of zeros, and leaves a file with nothing to remove as it is", () => {
    const wide = Buffer.alloc(16); wide.writeUInt32BE(1); wide.write("udta", 4, "latin1"); wide.writeBigUInt64BE(BigInt(16 + PLACE.length), 8);
    const open = Buffer.concat([Buffer.from("\0\0\0\0meta", "latin1"), Buffer.from(PLACE)]);
    for (const file of [Buffer.concat([wide, Buffer.from(PLACE)]), open, box("moov", box("udta", Buffer.from(PLACE)), Buffer.alloc(4))]) expect(cleanContent(file, "video/mp4").toString("latin1")).not.toContain(PLACE);
    const plain = box("moov", box("mvhd", Buffer.alloc(100)));
    expect(cleanContent(plain, "video/mp4")).toBe(plain);
  });

  it("refuses a file whose box sizes do not add up, rather than keeping what it could not read", () => {
    const short = Buffer.alloc(8); short.writeUInt32BE(4); short.write("free", 4, "latin1");
    const long = Buffer.alloc(8); long.writeUInt32BE(999); long.write("udta", 4, "latin1");
    for (const bad of [short, long, Buffer.concat([box("ftyp"), Buffer.from("junk")])]) expect(() => cleanContent(bad, "video/mp4")).toThrow(/corrupt MP4/);
  });
});
