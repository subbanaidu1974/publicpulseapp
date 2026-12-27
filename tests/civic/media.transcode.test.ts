import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests, useAuditWriter } from "../../server/civic/core";
import { SqliteDb, migrate as migrateData } from "../../server/data";
import { auditMigrations } from "../../server/data/schema/audit";
import { registerLibraryVideo, takedownLibraryVideo } from "../../server/media/admin";
import { mediaRouter } from "../../server/civic/mediahub";
import { videocastRouter } from "../../server/civic/videocast";
import { contentDb, setContentDb } from "../../server/media/db";
import { runMediaPurge } from "../../server/media/purge";
import { LibraryRepo, MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter, mediaProductionProblems } from "../../server/media/router";
import { hlsArgs, planCommands, posterArgs, RENDITIONS, safePath } from "../../server/media/transcode/args";
import { MAX_ATTEMPTS, renditionKey, runTranscodeQueue, STALE_MS } from "../../server/media/transcode/queue";
import { FakeTranscoder, FfmpegTranscoder, FAKE_MARK, setTranscoder, TranscodeFailed, transcoder, transcodeProblems } from "../../server/media/transcode/transcoder";
import { mkAdmin, type Admin } from "./notify/helpers";
import { auditDb } from "../../server/civic/core/asyncBridge";

const A = process.platform === "win32" ? "C:\\work" : "/work";
const IN = path.join(A, "in", "input.mp4"), OUT = path.join(A, "out");

describe("ffmpeg argument builder (S-260) @E2E-316", () => {
  it("builds fixed presets for 360p and 720p HLS and a poster, with no network, no shell and no metadata", () => {
    const [p360, p720] = RENDITIONS;
    const a = hlsArgs(IN, OUT, p360);
    expect(a.slice(a.indexOf("-i"), a.indexOf("-i") + 2)).toEqual(["-i", IN]);
    expect(a).toEqual(expect.arrayContaining(["-nostdin", "-protocol_whitelist", "file", "-vf", "scale=-2:360", "-c:v", "libx264", "-c:a", "aac", "-f", "hls", "-hls_playlist_type", "vod", "-map_metadata", "-1"]));
    expect(a[a.length - 1]).toBe(path.join(OUT, "360p", "index.m3u8"));
    expect(a[a.indexOf("-hls_segment_filename") + 1]).toBe(path.join(OUT, "360p", "seg%05d.ts"));
    const b = hlsArgs(IN, OUT, p720);
    expect(b[b.indexOf("-vf") + 1]).toBe("scale=-2:720");
    expect(b[b.length - 1]).toBe(path.join(OUT, "720p", "index.m3u8"));
    expect(b[b.indexOf("-crf") + 1]).not.toBe(a[a.indexOf("-crf") + 1]);
    const p = posterArgs(IN, OUT);
    expect(p).toEqual(expect.arrayContaining(["-frames:v", "1", "-ss", "1"]));
    expect(p[p.length - 1]).toBe(path.join(OUT, "poster.jpg"));
    expect(planCommands(IN, OUT).map((c) => c.name)).toEqual(["360p", "720p", "poster"]);
    // Every argument is a plain string: no part of a command is built from a title, a name or a request.
    for (const c of planCommands(IN, OUT)) for (const x of c.args) expect(typeof x).toBe("string");
  });

  it("refuses a path that is not absolute, starts like an option, names a URL or holds a line break, and checks the time limit", () => {
    for (const bad of ["relative/in.mp4", "-i", "--help", "http://example.org/x.mp4", "file://" + IN, IN + "\n-y", IN + "\0"]) {
      expect(() => safePath(bad, "input"), bad).toThrow(/unsafe/);
      expect(() => hlsArgs(bad, OUT, RENDITIONS[0])).toThrow(/unsafe/);
      expect(() => posterArgs(IN, bad)).toThrow(/unsafe/);
    }
    expect(hlsArgs(IN, OUT, RENDITIONS[0], { maxSeconds: 600 })).toEqual(expect.arrayContaining(["-t", "600"]));
    for (const bad of [0, -1, 1.5, 90_000]) expect(() => hlsArgs(IN, OUT, RENDITIONS[0], { maxSeconds: bad })).toThrow(/maxSeconds/);
  });

  it("the ffmpeg adapter runs every command through the program runner (stand-in, not a real ffmpeg) and reports a failure", async () => {
    const calls: { file: string; args: string[] }[] = [];
    const t = new FfmpegTranscoder(path.join(A, "ffmpeg"), { exec: async (file, args) => { calls.push({ file, args }); } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ff-"));
    try {
      await t.run(IN, dir);
      expect(calls.map((c) => c.file)).toEqual([path.join(A, "ffmpeg"), path.join(A, "ffmpeg"), path.join(A, "ffmpeg")]);
      expect(calls[0].args).toEqual(hlsArgs(IN, dir, RENDITIONS[0]));
      expect(fs.existsSync(path.join(dir, "360p")) && fs.existsSync(path.join(dir, "720p"))).toBe(true);
      expect(t.real).toBe(true);
      const failing = new FfmpegTranscoder(path.join(A, "ffmpeg"), { exec: async () => { throw new TranscodeFailed("ffmpeg failed: bad input"); } });
      await expect(failing.run(IN, dir)).rejects.toThrow(/bad input/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    expect(() => new FfmpegTranscoder("ffmpeg")).toThrow(/absolute/);
  });

  it("configuration: off by default, fake and ffmpeg are explicit, fake is refused in production, ffmpeg needs an absolute path", () => {
    setTranscoder(undefined);
    expect(transcoder({})).toBeNull();
    expect(transcoder({ MEDIA_TRANSCODER: "off" })).toBeNull();
    expect(transcoder({ MEDIA_TRANSCODER: "fake" })?.real).toBe(false);
    expect(transcoder({ MEDIA_TRANSCODER: "ffmpeg", MEDIA_FFMPEG_PATH: path.join(A, "ffmpeg") })?.name).toBe("ffmpeg");
    expect(transcoder({ MEDIA_TRANSCODER: "ffmpeg" })).toBeNull(); // no path, no guess
    expect(transcoder({ MEDIA_TRANSCODER: "ffmpeg", MEDIA_FFMPEG_PATH: "ffmpeg" })).toBeNull();
    expect(transcoder({ MEDIA_TRANSCODER: "bogus" })).toBeNull();
    expect(transcodeProblems({}, true)).toEqual([]);
    expect(transcodeProblems({ MEDIA_TRANSCODER: "fake" }, false)).toEqual([]);
    expect(transcodeProblems({ MEDIA_TRANSCODER: "fake" }, true)[0]).toMatch(/fake in production/);
    expect(transcodeProblems({ MEDIA_TRANSCODER: "ffmpeg" }, false)[0]).toMatch(/MEDIA_FFMPEG_PATH/);
    expect(transcodeProblems({ MEDIA_TRANSCODER: "bogus" }, false)[0]).toMatch(/off, fake or ffmpeg/);
  });
});

let server: Server;
let origin = "";
let dir = "";
const saved = { ...process.env };

beforeAll(async () => {
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  const app = express();
  app.use("/api/v1/civic/media", mediaRouter); // the hub first, as in server/civic
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  app.use("/api/v1/civic/videocast", videocastRouter);
  app.use((_req, res) => { res.status(404).json({ error: "fell through" }); });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; });
beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-transcode-test-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
  process.env.CIVIC_TOTP_WINDOW = "60";
  delete process.env.MEDIA_TRANSCODER;
  setTranscoder(undefined);
});
afterEach(async () => { setTranscoder(undefined); (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); });

const mp4 = (n: number): Buffer => Buffer.concat([Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isomiso2\0\0\x0b\xc0mdat", "latin1"), Buffer.alloc(3000, n)]);
async function call(method: string, p: string, who?: { token: string; code?: () => string }, body?: unknown, mfa = false) {
  const r = await fetch(origin + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { authorization: "Bearer " + who.token } : {}), ...((mfa || (method === "POST" && p.startsWith(V + "/admin"))) && who?.code ? { "x-totp-code": who.code() } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: Record<string, any> = {};
  try { json = JSON.parse(await r.text()); } catch { /* none */ }
  return { status: r.status, json };
}
const M = "/api/v1/civic/media", V = "/api/v1/civic/videocast";
async function uploadVideo(a: Admin, n = 1): Promise<string> {
  const file = mp4(n);
  const t = await call("POST", M + "/uploads", a, { purpose: "video", filename: "v.mp4", content_type: "video/mp4", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") });
  expect(t.status, JSON.stringify(t.json)).toBe(201);
  expect((await fetch(origin + t.json.url, { method: "PUT", headers: { "content-type": "video/mp4" }, body: new Uint8Array(file) })).status).toBe(200);
  expect((await call("POST", `${M}/uploads/${t.json.upload_id}/complete`, a)).status).toBe(200);
  return t.json.upload_id;
}
const TEXT = { title_en: "How to read your result", note_en: "A two minute explainer.", credit: "People Pulse, 2026", confirm_neutral: true, confirm_rights: true };
/** An uploaded, registered video; with `approveBy` also approved (by a different admin). Returns the video id and the media id. */
async function video(a: Admin, n = 1, approveBy?: Admin): Promise<{ v: string; m: string }> {
  const m = await uploadVideo(a, n);
  const v = (await call("POST", M + "/admin/library-videos", a, { media_id: m, ...TEXT }, true)).json.video_id as string;
  if (approveBy) expect((await call("POST", `${V}/admin/${v}/approve`, approveBy)).status).toBe(200);
  return { v, m };
}
const auditActions = async (): Promise<string[]> => (await auditDb().all("SELECT action FROM audit_log") as { action: string }[]).map((r) => r.action);
const NOW = () => new Date();
/** Files below a folder (empty folders do not count; the local store leaves them). */
const filesUnder = (d: string): string[] => (fs.existsSync(d) ? (fs.readdirSync(d, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => e.name) : []);

describe("video processing queue with the fake transcoder (S-260) @E2E-316", () => {
  it("does nothing while no transcoder is configured: the state stays queued and the original plays", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v } = await video(a, 1, b);
    const r = await runTranscodeQueue(NOW(), { transcoder: null });
    expect(r).toMatchObject({ transcoder: null, done: 0, waiting: 0 });
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json).toMatchObject({ transcode_state: "queued", transcoder: "not_configured", transcoder_real: false, renditions: [], poster: false, original_playable: true });
  });

  it("waits for the second administrator's approval, then makes renditions and a poster, and says the transcoder is not real", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v, m } = await video(a, 1);
    const fake = new FakeTranscoder();
    const first = await runTranscodeQueue(NOW(), { transcoder: fake });
    expect(first).toMatchObject({ transcoder: "fake", notApproved: 1, done: 0 });
    expect(fake.runs).toBe(0);
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json.transcode_state).toBe("queued");

    expect((await call("POST", `${V}/admin/${v}/approve`, b)).status).toBe(200);
    const second = await runTranscodeQueue(NOW(), { transcoder: fake });
    expect(second).toMatchObject({ done: 1, failed: 0 });
    const state = (await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json;
    expect(state).toMatchObject({ transcode_state: "ready", transcode_error: null, poster: true, original_playable: true });
    expect(state.renditions.map((x: { label: string }) => x.label)).toEqual(["360p", "720p"]);
    expect(state.renditions[0]).toMatchObject({ width: 640, height: 360, bitrate_kbps: 896 });

    const repo = new MediaRepo(await contentDb());
    expect((await repo.variants(m)).map((x) => x.variant)).toEqual(["hls_360p", "hls_720p", "poster"]);
    const playlist = fs.readFileSync(path.join(dir, "private", m + ".hls", "360p", "index.m3u8"), "utf8");
    expect(playlist.startsWith("#EXTM3U")).toBe(true);
    expect(playlist).toContain(FAKE_MARK); // never mistaken for a real encode
    expect(fs.existsSync(path.join(dir, ...renditionKey(m, "720p/seg00001.ts").split("/")))).toBe(true);
    expect(await auditActions()).toContain("media.transcode");
    // A second pass finds nothing to do.
    expect(await runTranscodeQueue(NOW(), { transcoder: fake })).toMatchObject({ waiting: 0, done: 0 });
    expect(fake.runs).toBe(1);
    // The original file and who may read it are unchanged.
    expect((await call("GET", `${M}/${m}/content`, a)).status).toBe(200);
  });

  it("two servers working the queue at once process each video exactly once", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    await video(a, 1, b); await video(a, 2, b);
    const fake = new FakeTranscoder();
    const [x, y] = await Promise.all([runTranscodeQueue(NOW(), { transcoder: fake }), runTranscodeQueue(NOW(), { transcoder: fake })]);
    expect(x.done + y.done).toBe(2);
    expect(fake.runs).toBe(2);
  });

  it("a failed run is tried again and, after the limit, stays failed with a short reason that holds no file content", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v, m } = await video(a, 1, b);
    const fake = new FakeTranscoder({ failures: 2 });
    expect(await runTranscodeQueue(NOW(), { transcoder: fake })).toMatchObject({ retried: 1, done: 0 });
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json).toMatchObject({ transcode_state: "queued", transcode_error: "fake transcoder: planned failure", renditions: [] });
    expect(await runTranscodeQueue(NOW(), { transcoder: fake })).toMatchObject({ retried: 1 });
    expect(await runTranscodeQueue(NOW(), { transcoder: fake })).toMatchObject({ done: 1 }); // the third try works
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json.transcode_state).toBe("ready");

    const c = await video(a, 2, b);
    const always = new FakeTranscoder({ failures: 99 });
    for (let i = 0; i < MAX_ATTEMPTS; i++) await runTranscodeQueue(NOW(), { transcoder: always });
    const lib = new LibraryRepo(await contentDb());
    expect(await lib.byVideo(c.v)).toMatchObject({ transcode_state: "failed", transcode_error: "fake transcoder: planned failure", transcode_attempts: MAX_ATTEMPTS });
    expect(await runTranscodeQueue(NOW(), { transcoder: always })).toMatchObject({ waiting: 0 }); // not tried again
    expect(filesUnder(path.join(dir, "private", c.m + ".hls"))).toEqual([]); // nothing half-made is left
    expect(m).not.toBe(c.m);
  });

  it("a run whose server died is picked up again, and one that keeps dying is failed", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v } = await video(a, 1, b);
    const lib = new LibraryRepo(await contentDb());
    const t0 = new Date("2026-12-05T10:00:00Z");
    expect(await lib.claimTranscode(v, t0.toISOString())).toBe(true);
    expect(await lib.claimTranscode(v, t0.toISOString())).toBe(false); // one claim only
    expect(await lib.requeueStale(new Date(t0.getTime() - 1).toISOString(), MAX_ATTEMPTS)).toBe(0);
    const fake = new FakeTranscoder();
    const later = new Date(t0.getTime() + STALE_MS + 1000);
    expect(await runTranscodeQueue(later, { transcoder: fake })).toMatchObject({ requeued: 1, done: 1 });
    // Out of attempts: failed instead of queued.
    const c = await video(a, 2, b);
    for (let i = 0; i < MAX_ATTEMPTS; i++) { await lib.claimTranscode(c.v, t0.toISOString()); await lib.requeueStale(new Date(t0.getTime() + STALE_MS).toISOString(), MAX_ATTEMPTS); }
    expect(await lib.byVideo(c.v)).toMatchObject({ transcode_state: "failed", transcode_error: "the run did not finish" });
  });

  it("a video taken down while it is processed leaves nothing behind, and a takedown purge removes the renditions with the file", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v, m } = await video(a, 1, b);
    const repo = new MediaRepo(await contentDb());
    const slow = new FakeTranscoder();
    const run = slow.run.bind(slow);
    slow.run = async (input, out) => { await run(input, out); await repo.softDelete(m, new Date().toISOString()); };
    expect(await runTranscodeQueue(NOW(), { transcoder: slow })).toMatchObject({ done: 0 });
    expect(fs.existsSync(path.join(dir, "private", m + ".hls", "360p", "seg00000.ts"))).toBe(false);
    expect(await repo.variants(m)).toEqual([]);

    const w = await video(a, 2, b);
    await runTranscodeQueue(NOW(), { transcoder: new FakeTranscoder() });
    expect(fs.existsSync(path.join(dir, "private", w.m + ".hls", "720p", "index.m3u8"))).toBe(true);
    // The orphan sweeper leaves rendition files of a live object alone.
    const old = new Date(Date.now() + 3 * 86_400_000);
    expect((await runMediaPurge(old)).orphans).toBe(0);
    expect(fs.existsSync(path.join(dir, "private", w.m + ".hls", "720p", "index.m3u8"))).toBe(true);
    const t = await call("POST", `${M}/admin/library-videos/${w.v}/takedown`, a, { purge_now: true }, true);
    expect(t.json.purged).toBe(true);
    expect(filesUnder(path.join(dir, "private", w.m + ".hls"))).toEqual([]);
    expect(fs.existsSync(path.join(dir, "private", w.m))).toBe(false);
    expect(v).not.toBe(w.v);
  });

  it("files that are not the layout of a rendition are refused, never stored", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v, m } = await video(a, 1, b);
    const odd = new FakeTranscoder();
    const run = odd.run.bind(odd);
    odd.run = async (input, out) => { await run(input, out); fs.writeFileSync(path.join(out, "extra.sh"), "x"); };
    expect(await runTranscodeQueue(NOW(), { transcoder: odd })).toMatchObject({ retried: 1 });
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json).toMatchObject({ transcode_state: "queued", transcode_error: "the transcoder wrote an unexpected file" });
    expect(filesUnder(path.join(dir, "private", m + ".hls"))).toEqual([]);
    const empty: FakeTranscoder = new FakeTranscoder({ segments: 0 });
    expect(await runTranscodeQueue(NOW(), { transcoder: empty })).toMatchObject({ retried: 1 });
    expect((await call("GET", `${M}/admin/videos/${v}/transcode`, a)).json.transcode_error).toBe("no 360p segments were written");
  });

  it("production refuses the fake transcoder when uploads are on", () => {
    const keep = { ...process.env };
    try {
      process.env.NODE_ENV = "production"; process.env.MEDIA_TRANSCODER = "fake";
      expect(mediaProductionProblems().join(" ")).toMatch(/fake in production/);
      process.env.MEDIA_TRANSCODER = "off";
      expect(mediaProductionProblems().join(" ")).not.toMatch(/transcod|fake/i);
      expect(() => createMediaStoreRouter()).toThrow(/refuses to start/); // the local store is refused in production anyway
    } finally { process.env = keep; }
  });
});

describe("media audit entries after the audit cutover (S-253) @E2E-441", () => {
  it("upload, registration, processing, takedown and purge all write through the new audit store", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const db = SqliteDb.open(":memory:");
    await migrateData(db, auditMigrations());
    useAuditWriter(db); // from here the synchronous audit() throws, so a caller left on it fails this test
    try {
      const m = await uploadVideo(a);
      const v = (await registerLibraryVideo(a.id, { media_id: m, ...TEXT })).video_id;
      expect((await call("POST", `${V}/admin/${v}/approve`, b)).status).toBe(200);
      expect(await runTranscodeQueue(NOW(), { transcoder: new FakeTranscoder() })).toMatchObject({ done: 1, failed: 0, retried: 0 });
      expect(await takedownLibraryVideo({ id: a.id, isAdmin: true, isReviewer: true }, v, { purge_now: true })).toMatchObject({ purged: true });
      const actions = (await db.all<{ action: string }>("SELECT action FROM audit_log ORDER BY seq")).map((r) => r.action);
      expect(actions).toEqual(expect.arrayContaining(["media.upload_start", "media.ready", "media.library.register", "media.transcode", "media.delete", "media.purged", "media.library.takedown"]));
    } finally { useAuditWriter(null); await db.close(); }
  });
});

describe("the v2 video list and processed files (S-270) @E2E-440", () => {
  const list = async (token: string, tag?: string) => {
    const r = await fetch(origin + M + "/videos", { headers: { authorization: "Bearer " + token, ...(tag ? { "if-none-match": tag } : {}) } });
    const text = await r.text();
    return { status: r.status, etag: r.headers.get("etag")!, text, items: text ? (JSON.parse(text).items as Record<string, unknown>[]) : [] };
  };

  it("hands out no rendition or poster link that nothing serves: the answer is the same before and after processing, and a takedown changes it", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v, m } = await video(a, 1, b);
    const before = await list(b.token);
    expect(before.items).toHaveLength(1);

    expect(await runTranscodeQueue(NOW(), { transcoder: new FakeTranscoder() })).toMatchObject({ done: 1 });
    const after = await list(b.token);
    expect(after.items[0]).toMatchObject({ id: v, kind: "link", media_url: `${M}/${m}/content`, poster_url: null, manifest_url: null, renditions: [], duration_ms: null });
    expect(after.text).toBe(before.text);
    expect(after.etag).toBe(before.etag);
    expect((await list(b.token, before.etag)).status).toBe(304);
    // The one link in the answer is served to a signed-in reader and to nobody anonymous; the processed files are not served at all.
    expect((await fetch(origin + (after.items[0].media_url as string), { headers: { authorization: "Bearer " + b.token } })).status).toBe(200);
    expect((await fetch(origin + (after.items[0].media_url as string))).status).toBe(401);
    expect((await call("GET", `${M}/${m}.hls/poster.jpg`, b)).status).toBe(404);

    expect((await call("POST", `${M}/admin/library-videos/${v}/takedown`, a, {}, true)).status).toBe(200);
    const gone = await list(b.token, before.etag);
    expect(gone.status).toBe(200);
    expect(gone.items).toEqual([]);
    expect(gone.etag).not.toBe(before.etag);
  });
});

describe("the v2 video list with video serving on (S-270, stand-in transcoder) @E2E-440", () => {
  afterEach(() => { delete process.env.MEDIA_VIDEO_SERVING; });
  const list = async (token: string, tag?: string) => {
    const r = await fetch(origin + M + "/videos", { headers: { authorization: "Bearer " + token, ...(tag ? { "if-none-match": tag } : {}) } });
    const text = await r.text();
    return { status: r.status, etag: r.headers.get("etag")!, items: text ? (JSON.parse(text).items as Record<string, unknown>[]) : [] };
  };

  it("gives signed poster, manifest, original and caption addresses that play without a session, and none after a takedown", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const { v } = await video(a, 1);
    process.env.MEDIA_VIDEO_SERVING = "1";
    expect((await call("PUT", `${M}/admin/videos/${v}/captions/en`, a, { vtt: "WEBVTT\n\n00:00.000 --> 00:02.000\nWelcome.\n" }, true)).status).toBe(200);
    const read = (await call("GET", `${M}/admin/videos/${v}/captions`, a)).json.captions_hash;
    expect((await call("POST", `${V}/admin/${v}/approve`, b, { captions_hash: read })).status).toBe(200);
    const before = await list(b.token);
    expect(before.items[0]).toMatchObject({ id: v, poster_url: null, manifest_url: null });

    expect(await runTranscodeQueue(NOW(), { transcoder: new FakeTranscoder() })).toMatchObject({ done: 1 });
    const after = await list(b.token, before.etag);
    expect(after.status).toBe(200);
    const item = after.items[0] as { media_url: string; poster_url: string; manifest_url: string; captions: { lang: string; url: string }[] };
    expect(item.media_url).toMatch(/\/civic\/media\/play\/.+\/original$/);
    expect(item.poster_url).toMatch(/\/poster\.jpg$/);
    expect(item.manifest_url).toMatch(/\/master\.m3u8$/);
    expect(item.captions.map((c) => c.lang)).toEqual(["en"]);
    for (const url of [item.media_url, item.poster_url, item.manifest_url, item.captions[0].url]) expect((await fetch(origin + url)).status, url).toBe(200);
    expect((await list(b.token, after.etag)).status).toBe(304);

    expect((await call("POST", `${M}/admin/library-videos/${v}/takedown`, a, {}, true)).status).toBe(200);
    expect((await list(b.token, after.etag)).items).toEqual([]);
    for (const url of [item.media_url, item.poster_url, item.manifest_url]) expect((await fetch(origin + url)).status, url).toBe(404);
  });
});
