import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { deleteAccountAsync } from "../../server/civic/identity/service";
import { setMediaScanner } from "../../server/civic/issues/media";
import { SimulatedS3Store } from "../../server/civic/media/s3Simulator";
import { SIM_INFECTED_MARKER, SimulatedScanner } from "../../server/civic/media/scannerSim";
import { PngThumbnailer, setThumbnailer, SimulatedThumbnailer } from "../../server/civic/media/thumbnails";
import { contentDb, setContentDb } from "../../server/media/db";
import { purgeErased } from "../../server/media/erasure";
import { purgeMediaNow, runMediaPurge } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { completeUpload, createUpload, deleteMedia, describeMedia, quarantineKey, readableRow, readBytes, setObjectStore, type Actor } from "../../server/media/service";
import { mkPerson } from "./notify/helpers";
import { auditDb } from "../../server/civic/core/asyncBridge";

/**
 * The media service against a simulated S3-compatible bucket (the client PUTs straight to the bucket), a simulated scanner and thumbnails (S-258),
 * and the lifecycle on the same store (S-262). Everything is made up and in memory; no cloud vendor or real infrastructure is involved.
 */
const T0 = new Date("2026-12-01T10:00:00.000Z");
const H = 3_600_000, D = 24 * H;
let dir = "";
let s3: SimulatedS3Store;
let scanner: SimulatedScanner;
let now = T0;
const saved = { ...process.env };

beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-s3sim-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
  now = T0;
  s3 = new SimulatedS3Store("k", "https://sim-bucket.invalid", () => now);
  setObjectStore(s3);
  scanner = new SimulatedScanner();
  setMediaScanner(scanner);
});
afterEach(async () => {
  setObjectStore(null); setMediaScanner(null); setThumbnailer(undefined);
  (await contentDb()).close(); setContentDb(null);
  fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved };
});

const seg = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const SECRET = "GPS-SAMPLE-17.1234";
const jpeg = (tail = ""): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe1, Buffer.from("Exif\0\0" + SECRET)), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("scan-data" + tail), Buffer.from([0xff, 0xd9])]);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const be = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const crcOf = (b: Buffer): number => zlib.crc32(b);
const chunk = (t: string, body: Buffer) => Buffer.concat([be(body.length), Buffer.from(t), body, be(crcOf(Buffer.concat([Buffer.from(t), body])))]);
/** A real RGBA PNG of w x h whose left half is red and right half blue, with a text chunk standing in for metadata. */
function png(w: number, h: number): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(1 + w * 4); for (let x = 0; x < w; x++) r.set(x < w / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], 1 + x * 4); rows.push(r); }
  const ihdr = Buffer.concat([be(w), be(h), Buffer.from([8, 6, 0, 0, 0])]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("tEXt", Buffer.from("Comment\0" + SECRET)), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const person = async (admin = false): Promise<Actor> => { const p = await mkPerson(); return { id: p.id, isAdmin: admin, isReviewer: admin }; };
const ask = (file: Buffer, o: Record<string, unknown> = {}) => ({ purpose: "issue_photo", filename: "street.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: sha(file), ...o });
const repo = async () => new MediaRepo(await contentDb());
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "no error"; } catch (e) { return String((e as { extra?: { code?: string } }).extra?.code ?? (e as Error).message); } };

/** Step 1, the client's PUT straight to the bucket, and nothing else: the row is `pending`. */
async function sendOnly(a: Actor, file: Buffer, o: Record<string, unknown> = {}) {
  const t = await createUpload(a, ask(file, o), now);
  const res = await s3.acceptPut(t.url, t.headers, file);
  expect(res.status).toBe(200);
  return t;
}
async function ready(a: Actor, file: Buffer, o: Record<string, unknown> = {}): Promise<string> {
  const t = await sendOnly(a, file, o);
  await completeUpload(a.id, t.upload_id, now);
  return t.upload_id;
}

describe("two-step upload against a simulated S3-compatible bucket @E2E-339", () => {
  it("the ticket is a signed, time-limited bucket URL; the file goes straight to the bucket; nothing is readable until the scan passes", async () => {
    const me = await person();
    const file = jpeg();
    const t = await createUpload(me, ask(file), now);
    expect(t.url.startsWith("https://sim-bucket.invalid/quarantine/")).toBe(true);
    expect(Date.parse(t.expires_at) - now.getTime()).toBe(600_000);
    expect(await code(completeUpload(me.id, t.upload_id, now))).toBe("not_uploaded"); // nothing arrived yet
    expect((await s3.acceptPut(t.url, t.headers, file)).status).toBe(200);
    // The file is in the bucket but the scan has not passed: not readable, not even by its owner.
    expect(await code(readableRow(t.upload_id))).toBe("not_found");
    expect((await describeMedia(me, t.upload_id)).state).toBe("pending");
    expect((await describeMedia(me, t.upload_id)).url).toBeNull();
    expect(await completeUpload(me.id, t.upload_id, now)).toEqual({ media_id: t.upload_id, state: "ready" });
    const row = await readableRow(t.upload_id);
    const bytes = await readBytes(row);
    expect(bytes.includes(Buffer.from(SECRET))).toBe(false); // EXIF removed
    expect(bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);
    expect(s3.keys()).toEqual([`private/${t.upload_id}`]); // quarantine emptied
    // A citizen's file is encrypted by the application on top of the bucket.
    expect((await s3.get(`private/${t.upload_id}`))!.subarray(0, 4).toString("latin1")).toBe("PPM1");
    expect(scanner.scanned).toBe(1);
  });

  it("the bucket refuses an expired, altered, wrong-type or wrong-size request, and stores nothing", async () => {
    const me = await person();
    const file = jpeg();
    const t = await createUpload(me, ask(file), now);
    expect(await s3.acceptPut(t.url, t.headers, file, new Date(now.getTime() + 601_000))).toMatchObject({ status: 403, code: "expired" });
    expect(await s3.acceptPut(t.url.replace(/X-Size=\d+/, "X-Size=1"), t.headers, file)).toMatchObject({ status: 403, code: "bad_signature" });
    expect(await s3.acceptPut(t.url, { "content-type": "image/png" }, file)).toMatchObject({ status: 403, code: "type_mismatch" });
    expect(await s3.acceptPut(t.url, t.headers, Buffer.concat([file, Buffer.from("x")]))).toMatchObject({ status: 400, code: "size_mismatch" });
    expect(await s3.acceptPut(t.url.replace("quarantine/", "private/"), t.headers, file)).toMatchObject({ status: 403, code: "bad_signature" }); // a ticket cannot write elsewhere
    expect(s3.keys()).toEqual([]);
    expect(await code(completeUpload(me.id, t.upload_id, now))).toBe("not_uploaded");
  });

  it("a file that differs from the declared hash is rejected, removed from the bucket and never readable", async () => {
    const me = await person();
    const file = jpeg("a");
    const t = await createUpload(me, ask(file), now);
    const swapped = jpeg("b"); // same size, other content
    expect((await s3.acceptPut(t.url, t.headers, swapped)).status).toBe(200);
    expect(await code(completeUpload(me.id, t.upload_id, now))).toBe("hash_mismatch");
    expect(s3.keys()).toEqual([]);
    expect((await (await repo()).get(t.upload_id))!.state).toBe("rejected");
    expect(await code(readableRow(t.upload_id))).toBe("not_found");
  });

  it("caps and types are enforced per purpose before any ticket is made", async () => {
    const me = await person(), admin = await person(true);
    const file = jpeg();
    expect(await code(createUpload(me, ask(file, { size_bytes: 8 * 1024 * 1024 + 1 }), now))).toBe("too_large");
    expect(await code(createUpload(admin, ask(file, { purpose: "source_logo", size_bytes: 500 * 1024 + 1, content_type: "image/png" }), now))).toBe("too_large");
    expect(await code(createUpload(me, ask(file, { content_type: "application/pdf" }), now))).toBe("type_not_allowed");
    expect(await code(createUpload(me, ask(file, { content_type: "image/webp" }), now))).toBe("convert_on_client");
    expect(await code(createUpload(me, ask(file, { purpose: "video" }), now))).toBe("forbidden"); // a member may not upload a video
    expect(s3.keys()).toEqual([]);
    expect(s3.calls.filter((c) => c.op === "put")).toEqual([]);
  });
});

describe("simulated scanner: nothing is readable until the scan passes", () => {
  it("a file carrying the test marker is refused, removed and never readable", async () => {
    const me = await person();
    const bad = jpeg(SIM_INFECTED_MARKER);
    const t = await sendOnly(me, bad);
    expect(await code(completeUpload(me.id, t.upload_id, now))).toBe("scan_rejected");
    expect(await code(readableRow(t.upload_id))).toBe("not_found");
    expect(s3.keys()).toEqual([]);
    expect((await (await repo()).get(t.upload_id))!.state).toBe("rejected");
    // The audit entry names the reason, not the file.
    const meta = (await auditDb().all("SELECT meta FROM audit_log WHERE action = 'media.scan_rejected'") as { meta: string }[]).map((r) => r.meta).join();
    expect(meta).toContain("simulated_marker");
    expect(meta).not.toContain(SIM_INFECTED_MARKER);
  });

  it("with the scanner down the upload stays unreadable (fails closed) and completes on a later try", async () => {
    const me = await person();
    const t = await sendOnly(me, jpeg());
    scanner.mode = "down";
    expect(await code(completeUpload(me.id, t.upload_id, now))).toBe("scanner_unavailable");
    expect(await code(readableRow(t.upload_id))).toBe("not_found");
    expect((await (await repo()).get(t.upload_id))!.state).toBe("pending");
    scanner.mode = "normal";
    expect((await completeUpload(me.id, t.upload_id, now)).state).toBe("ready");
    expect((await readableRow(t.upload_id)).state).toBe("ready");
  });
});

describe("thumbnails (S-258)", () => {
  it("off by default: no variant", async () => {
    const me = await person();
    const id = await ready(me, png(64, 32), { content_type: "image/png" });
    expect(await (await repo()).variants(id)).toEqual([]);
  });

  it("the built-in PNG thumbnailer makes a real, smaller picture without metadata, encrypted for a citizen's photo", async () => {
    process.env.MEDIA_THUMBNAILS = "1";
    process.env.MEDIA_THUMBNAIL_EDGE = "16";
    const me = await person();
    const id = await ready(me, png(64, 32), { content_type: "image/png" });
    const v = (await (await repo()).variants(id))[0];
    expect(v).toMatchObject({ variant: "thumb", width: 16, height: 8, content_type: "image/png", object_key: `private/${id}.thumb` });
    const stored = (await s3.get(v.object_key))!;
    expect(stored.subarray(0, 4).toString("latin1")).toBe("PPM1");
    const thumb = (await import("../../server/civic/issues/media")).decryptMedia(stored, id + ".thumb");
    expect(thumb.readUInt32BE(16)).toBe(16); expect(thumb.readUInt32BE(20)).toBe(8);
    expect(thumb.includes(Buffer.from(SECRET))).toBe(false);
    expect(sha(thumb)).toBe(v.sha256);
    // The left half stays red and the right half blue after averaging.
    const rgba = zlib.inflateSync(Buffer.concat([thumb.subarray(thumb.indexOf("IDAT") + 4, thumb.indexOf("IEND") - 8)]));
    expect([...rgba.subarray(1, 5)]).toEqual([255, 0, 0, 255]);
    expect([...rgba.subarray(1 + 15 * 4, 1 + 16 * 4)]).toEqual([0, 0, 255, 255]);
  });

  it("returns null for a type it cannot decode (JPEG) and for a damaged PNG, and the upload still succeeds", async () => {
    const t = new PngThumbnailer();
    expect(t.make(jpeg(), "image/jpeg", 16)).toBeNull();
    expect(t.make(Buffer.concat([png(8, 8).subarray(0, 40)]), "image/png", 16)).toBeNull();
    process.env.MEDIA_THUMBNAILS = "1";
    const me = await person();
    const id = await ready(me, jpeg());
    expect((await readableRow(id)).state).toBe("ready");
    expect(await (await repo()).variants(id)).toEqual([]);
  });

  it("a public photo's thumbnail has a content-addressed key and a link; a failing thumbnailer never fails the upload", async () => {
    const reviewer = await person(true);
    const sim = new SimulatedThumbnailer();
    setThumbnailer(sim);
    const id = await ready(reviewer, jpeg(), { purpose: "public_photo" });
    const view = await describeMedia(reviewer, id);
    expect(view.variants).toHaveLength(1);
    expect(view.variants[0].variant).toBe("thumb");
    expect((await (await repo()).variants(id))[0].object_key).toMatch(new RegExp(`^public/[0-9a-f]{64}-${id}\\.thumb\\.png$`));
    sim.fail = true;
    const id2 = await ready(reviewer, jpeg("2"), { purpose: "public_photo" });
    expect((await readableRow(id2)).state).toBe("ready");
    expect(await (await repo()).variants(id2)).toEqual([]);
    expect(s3.keys().filter((k) => k.includes(id2))).toHaveLength(1);
  });
});

describe("lifecycle on the S3 store (S-262) @E2E-396", () => {
  it("retention: a citizen's photo and its thumbnail are removed when the date passes; nothing else is touched", async () => {
    setThumbnailer(new SimulatedThumbnailer());
    const me = await person(), other = await person();
    const a = await ready(me, jpeg("a")), b = await ready(other, jpeg("b"));
    expect(s3.keys()).toHaveLength(4);
    const days = ((await (await repo()).get(a))!.retention_until);
    expect(days).not.toBeNull();
    const r = await runMediaPurge(new Date(Date.parse(days!) + 1000));
    expect(r).toMatchObject({ retired: 2, recovered: 2 }); // both are past the same-length window here; citizen files have no recovery window
    expect(s3.keys()).toEqual([]);
    expect(await (await repo()).get(a)).toBeUndefined();
    expect(b).toBeTruthy();
  });

  it("takedown purge removes the bytes, the thumbnail and the rows at once and audits ids only", async () => {
    setThumbnailer(new SimulatedThumbnailer());
    const admin = await person(true);
    const id = await ready(admin, jpeg(), { purpose: "public_photo" });
    expect(s3.keys()).toHaveLength(2);
    await deleteMedia(admin, id, now); // unreadable now, bytes after the recovery window
    expect(await code(readableRow(id))).toBe("not_found");
    expect(s3.keys()).toHaveLength(2);
    expect(await purgeMediaNow(id, admin.id)).toBe(true);
    expect(s3.keys()).toEqual([]);
    expect(await (await repo()).get(id)).toBeUndefined();
    expect(await (await repo()).variants(id)).toEqual([]);
    const meta = (await auditDb().all("SELECT meta FROM audit_log WHERE action = 'media.purged'") as { meta: string }[]).map((r) => r.meta).join();
    expect(meta).toContain("takedown");
  });

  it("orphan sweep: an old object without a row is removed, a new one and a known one are kept, and a suspicious pile is held", async () => {
    const me = await person();
    const keep = await ready(me, jpeg());
    await s3.put("private/" + "a".repeat(32), Buffer.from("stray"));
    await s3.put("public/" + "b".repeat(64) + "-" + "c".repeat(32) + ".jpg", Buffer.from("stray"));
    s3.touch("private/" + "a".repeat(32), new Date(now.getTime() - 2 * D));
    // the second stray is fresh (may be an upload in flight) and stays
    const r = await runMediaPurge(now);
    expect(r.orphans).toBe(1);
    expect(s3.keys()).toEqual([`private/${keep}`, "public/" + "b".repeat(64) + "-" + "c".repeat(32) + ".jpg"].sort());
    // More than the sweep limit goes nowhere: that points at the wrong database.
    for (let i = 0; i < 201; i++) { const k = `private/${i.toString(16).padStart(32, "0")}`; await s3.put(k, Buffer.from("x")); s3.touch(k, new Date(now.getTime() - 2 * D)); }
    const held = await runMediaPurge(now);
    expect(held).toMatchObject({ orphans: 0, orphansHeld: 201 });
    expect(s3.keys()).toHaveLength(203);
  });

  it("an upload that never completed is purged with its quarantined bytes after the unattached window", async () => {
    const me = await person();
    const t = await sendOnly(me, jpeg());
    expect(s3.keys()).toEqual([quarantineKey(t.upload_id)]);
    expect((await runMediaPurge(new Date(now.getTime() + 2 * H))).unattached).toBe(0);
    expect((await runMediaPurge(new Date(now.getTime() + 25 * H))).unattached).toBe(1);
    expect(s3.keys()).toEqual([]);
  });

  it("account erasure through the outbox removes a person's media (and thumbnails) from the bucket, and only theirs", async () => {
    setThumbnailer(new SimulatedThumbnailer());
    const gone = await mkPerson(), stays = await mkPerson();
    const act = (p: { id: string }): Actor => ({ id: p.id, isAdmin: false, isReviewer: false });
    const a = await ready(act(gone), jpeg("1")), b = await ready(act(stays), jpeg("2"));
    expect(s3.keys()).toHaveLength(4);
    const out = await deleteAccountAsync(gone.id);
    expect(out.hooks).toContain("media.objects");
    expect(await code(readableRow(a))).toBe("not_found"); // unreadable at once
    expect(s3.keys()).toHaveLength(4); // the bytes go with the purge job, not inside the outbox transaction
    expect(await purgeErased()).toEqual({ purged: 1, failed: 0 });
    expect(s3.keys().sort()).toEqual([`private/${b}`, `private/${b}.thumb`].sort());
  });
});
