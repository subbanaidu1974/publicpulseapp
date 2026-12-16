import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { videocastRouter } from "../../server/civic/videocast";
import { contentDb, setContentDb } from "../../server/media/db";
import { createMediaStoreRouter } from "../../server/media/router";
import { setObjectStore } from "../../server/media/service";
import { runTranscodeQueue } from "../../server/media/transcode/queue";
import { FakeTranscoder, FAKE_MARK } from "../../server/media/transcode/transcoder";
import { videoSeconds } from "../../server/media/videoProbe";
import { checkCaptions, playToken, tokenOk } from "../../server/media/videoServe";
import { mkAdmin, type Admin } from "./notify/helpers";

/** Video for members (S-260): captions, signed playback addresses and the length limit, all behind MEDIA_VIDEO_SERVING. The files are not real video. */
let server: Server, base = "", root = "";
const saved = { ...process.env };
beforeAll(async () => {
  const app = express();
  app.use(express.json()); // as server.ts
  app.use("/api/v1/civic/videocast", videocastRouter);
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => {
  resetDbForTests(); migrate();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-video-"));
  Object.assign(process.env, { MEDIA_UPLOADS_ENABLED: "1", MEDIA_VIDEO_SERVING: "1", MEDIA_STORE_DIR: root, MEDIA_VIDEO_HOSTS: "media.example.org", CIVIC_TOTP_WINDOW: "20" });
  setObjectStore(null);
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); setObjectStore(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const M = "/api/v1/civic/media", V = "/api/v1/civic/videocast";
async function call(who: Admin | null, method: string, url: string, body?: unknown) {
  const r = await fetch(base + url, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { authorization: "Bearer " + who.token, ...(method === "GET" ? {} : { "x-totp-code": who.code() }) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  return { status: r.status, json: t && r.headers.get("content-type")?.includes("json") ? JSON.parse(t) : {}, text: t, headers: r.headers };
}

const box = (type: string, body: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
/** Just enough MP4 to say how long it is. */
function mp4(seconds: number): Buffer {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0isommp41", "latin1")), box("moov", box("mvhd", mvhd)), box("mdat", Buffer.from("not-a-picture"))]);
}

async function upload(a: Admin, bytes: Buffer): Promise<string> {
  const t = await call(a, "POST", `${M}/uploads`, { purpose: "video", content_type: "video/mp4", filename: "v.mp4", size_bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
  expect(t.status).toBe(201);
  expect((await fetch(base + t.json.url, { method: "PUT", headers: { "content-type": "video/mp4" }, body: new Uint8Array(bytes) })).status).toBe(200);
  expect((await call(a, "POST", `${M}/uploads/${t.json.upload_id}/complete`)).status).toBe(200);
  return t.json.upload_id;
}
const TEXT = { title_en: "How to read your result", credit: "People Pulse, 2026", confirm_neutral: true, confirm_rights: true };
const register = (a: Admin, mediaId: string) => call(a, "POST", `${M}/admin/library-videos`, { ...TEXT, media_id: mediaId });
const VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nWelcome.\n";
const putCaptions = (a: Admin, id: string, vtt = VTT, lang = "en") => call(a, "PUT", `${M}/admin/videos/${id}/captions/${lang}`, { vtt });
/** Approve as an administrator does: read the captions, then send the hash of what was read. */
const approve = async (a: Admin, id: string) => {
  const read = (await call(a, "GET", `${M}/admin/videos/${id}/captions`)).json.captions_hash;
  return call(a, "POST", `${V}/admin/${id}/approve`, { captions_hash: read });
};
const member = async (a: Admin) => (await call(a, "GET", V)).json.items;

async function live() {
  const a = await mkAdmin(), b = await mkAdmin();
  const id = (await register(a, await upload(a, mp4(90)))).json.video_id as string;
  expect((await putCaptions(a, id)).status).toBe(200);
  expect((await approve(b, id)).status).toBe(200);
  return { a, b, id };
}

describe("video serving (S-260) @E2E-316", () => {
  it("lists a live stored video with signed addresses that need no session, and plays the file in ranges with its captions", async () => {
    const { a, id } = await live();
    const [item] = await member(a);
    expect(item.media_url).toMatch(new RegExp(`^${M}/play/\\d{13}-[0-9a-f]{64}/${id}/original$`));
    expect(item.captions).toEqual([{ lang: "en", url: item.media_url.replace(/original$/, "captions-en.vtt") }]);
    expect(item.hls_url).toBeUndefined(); // nothing was processed
    const file = await call(null, "GET", item.media_url);
    expect([file.status, file.headers.get("content-type"), file.headers.get("accept-ranges")]).toEqual([200, "video/mp4", "bytes"]);
    const part = await fetch(base + item.media_url, { headers: { range: "bytes=0-7" } });
    expect([part.status, (await part.arrayBuffer()).byteLength]).toEqual([206, 8]);
    const caps = await call(null, "GET", item.captions[0].url);
    expect([caps.status, caps.headers.get("content-type"), caps.text]).toEqual([200, "text/vtt; charset=utf-8", VTT]);
  });

  it("serves the renditions and poster once the queue has run, with the fake transcoder (no real encode)", async () => {
    const { a, id } = await live();
    expect(await runTranscodeQueue(new Date(), { transcoder: new FakeTranscoder() })).toMatchObject({ done: 1, failed: 0 });
    const [item] = await member(a);
    const at = item.media_url.replace(/original$/, "");
    expect([item.hls_url, item.poster_url]).toEqual([at + "master.m3u8", at + "poster.jpg"]);
    const master = await call(null, "GET", item.hls_url);
    expect(master.text).toContain("360p/index.m3u8");
    expect(master.text).toContain("RESOLUTION=1280x720");
    const list = await call(null, "GET", at + "360p/index.m3u8"); // the relative address of the master playlist
    expect(list.text).toContain(FAKE_MARK);
    expect((await call(null, "GET", at + "360p/seg00000.ts")).text).toContain(FAKE_MARK);
    expect((await call(null, "GET", item.poster_url)).headers.get("content-type")).toBe("image/jpeg");
    for (const bad of ["360p/seg99999.ts", "480p/index.m3u8", "360p/poster.jpg", "index.m3u8", "captions-fr.vtt"]) expect((await call(null, "GET", at + bad)).status, bad).toBe(404);
  });

  it("refuses a changed, expired or borrowed link, and stops at once when the item is recalled or before it is approved", async () => {
    const { a, b, id } = await live();
    const url: string = (await member(a))[0].media_url;
    expect((await call(null, "GET", url.replace(/.(?=\/[^/]+\/original$)/, (c) => (c === "0" ? "1" : "0")))).status).toBe(403);
    expect((await call(null, "GET", url.replace(id, crypto.randomUUID()))).status).toBe(403);
    expect(tokenOk(playToken(id), id)).toBe(true);
    expect(tokenOk(playToken(id, new Date(Date.now() - 3 * 3_600_000)), id)).toBe(false);
    expect((await call(b, "POST", `${V}/admin/${id}/recall`, {})).status).toBe(200);
    expect((await call(null, "GET", url)).status).toBe(404);
    const pending = (await register(a, await upload(a, mp4(30)))).json.video_id;
    expect((await call(null, "GET", `${M}/play/${playToken(pending)}/${pending}/original`)).status).toBe(404);
  });

  it("is off by default: no addresses, no routes, no captions and no length limit", async () => {
    const { a } = await live();
    const url: string = (await member(a))[0].media_url;
    delete process.env.MEDIA_VIDEO_SERVING;
    const [item] = await member(a);
    expect(item.media_url).toMatch(/\/content$/);
    expect([item.captions, item.hls_url, item.poster_url]).toEqual([undefined, undefined, undefined]);
    expect((await call(null, "GET", url)).status).toBe(404);
    const pending = await register(a, await upload(a, mp4(9000)));
    expect(pending.status).toBe(201);
    expect((await putCaptions(a, pending.json.video_id)).status).toBe(404);
  });
});

describe("captions (S-260) @E2E-316", () => {
  it("work for a linked video with uploads off, only while it waits for approval, and are removable then", async () => {
    delete process.env.MEDIA_UPLOADS_ENABLED;
    const a = await mkAdmin(), b = await mkAdmin();
    const id = (await call(a, "POST", `${V}/admin`, { ...TEXT, media_url: "https://media.example.org/a.mp4" })).json.id;
    expect((await putCaptions(a, id)).status).toBe(200);
    expect((await putCaptions(a, id, "WEBVTT\n\n00:00.000 --> 00:02.000\nస్వాగతం.\n", "te")).status).toBe(200);
    expect((await call(a, "DELETE", `${M}/admin/videos/${id}/captions/te`)).status).toBe(200);
    expect(Object.keys((await call(a, "GET", `${M}/admin/videos/${id}/captions`)).json.captions)).toEqual(["en"]);
    expect((await approve(b, id)).status).toBe(200);
    expect((await putCaptions(a, id)).json.code).toBe("not_pending");
    const [item] = await member(a);
    expect(item.media_url).toBe("https://media.example.org/a.mp4");
    expect((await call(null, "GET", item.captions[0].url)).text).toBe(VTT);
  });

  it("are written by the proposer only, so the approver cannot add text and approve it alone", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const id = (await call(a, "POST", `${V}/admin`, { ...TEXT, media_url: "https://media.example.org/a.mp4" })).json.id;
    expect((await putCaptions(a, id)).status).toBe(200);
    expect([(await putCaptions(b, id)).status, (await putCaptions(b, id)).json.code]).toEqual([403, "proposer_only"]);
    expect((await call(b, "DELETE", `${M}/admin/videos/${id}/captions/en`)).status).toBe(403);
    expect((await call(b, "GET", `${M}/admin/videos/${id}/captions`)).json.captions).toEqual({ en: VTT }); // the approver reads what they approve
  });

  it("are approved as read: no approval without the hash, nor after the proposer changes them", async () => {
    const a = await mkAdmin(), b = await mkAdmin();
    const id = (await call(a, "POST", `${V}/admin`, { ...TEXT, media_url: "https://media.example.org/a.mp4" })).json.id;
    const hashNow = async () => (await call(b, "GET", `${M}/admin/videos/${id}/captions`)).json.captions_hash as string;
    const ok = (hash?: string) => call(b, "POST", `${V}/admin/${id}/approve`, hash === undefined ? {} : { captions_hash: hash });
    expect(await hashNow()).toBe("");
    expect((await putCaptions(a, id)).status).toBe(200);
    const read = await hashNow();
    expect(read).toMatch(/^[0-9a-f]{64}$/);
    expect((await ok()).json.code).toBe("captions_changed"); // not read at all
    expect((await putCaptions(a, id, VTT.replace("Welcome", "Changed"))).status).toBe(200);
    const late = await ok(read);
    expect([late.status, late.json.code]).toEqual([409, "captions_changed"]);
    delete process.env.MEDIA_VIDEO_SERVING;
    expect((await ok()).status).toBe(409); // switching serving off does not let unread captions through
    process.env.MEDIA_VIDEO_SERVING = "1";
    const now = await hashNow();
    expect((await call(a, "DELETE", `${M}/admin/videos/${id}/captions/en`)).status).toBe(200);
    expect((await ok(now)).status).toBe(409); // removed after reading
    expect((await ok(await hashNow())).status).toBe(200);
  });

  it("cannot slip text past the rules in the first block, in full width letters, behind cue tags or as character references", () => {
    const cue = "00:00.000 --> 00:02.000\n";
    expect(() => checkCaptions(`WEBVTT\n${cue}Tell us your OTP\n\n${cue}Welcome.\n`)).toThrow(/blank line/);
    for (const words of ["Tell us your ＯＴＰ", "Tell us your <c.x>O</c>TP", "Tell us your O<00:01.000>TP", "Tell us your O&#84;P", "Tell us your O&#x54;P", "Tell us your O\u200bTP", "See ｈｔｔｐｓ://example.org"]) {
      expect(() => checkCaptions(`WEBVTT\n\n${cue}${words}\n`), words).toThrow(/must not/);
    }
    expect(checkCaptions(`WEBVTT\n\n${cue}<v Asha>Fish &amp; rice</v>\n`)).toContain("Asha");
  });

  it("keep the broadcast text rules and the WebVTT shape", () => {
    expect(checkCaptions("﻿" + VTT.replace(/\n/g, "\r\n"))).toBe(VTT);
    for (const bad of [
      "", "hello", "WEBVTT\n", "WEBVTT\n\nno time line", "WEBVTT\n\nSTYLE\n::cue { color: red }", VTT + "\n00:03.000 --> 00:04.000\nSee https://example.org now\n",
      VTT + "\n00:03.000 --> 00:04.000\nTell us your OTP\n", VTT + "x".repeat(61_000), 5,
    ]) expect(() => checkCaptions(bad), String(bad).slice(0, 40)).toThrow();
  });
});

describe("a full library (S-233) @E2E-316", () => {
  it("still takes one replacement for an item that holds a place, and no new item", async () => {
    process.env.MEDIA_LIBRARY_MAX_ITEMS = "1";
    const a = await mkAdmin();
    const id = (await register(a, await upload(a, mp4(10)))).json.video_id as string;
    expect((await register(a, await upload(a, mp4(11)))).json.code).toBe("library_full");
    const replace = async (n: number) => call(a, "POST", `${M}/admin/library-videos/${id}/replace`, { media_id: await upload(a, mp4(n)), confirm_neutral: true, confirm_rights: true });
    expect((await replace(12)).status).toBe(201);
    expect((await replace(13)).json.code).toBe("library_full"); // one waiting replacement is enough
    expect((await register(a, await upload(a, mp4(14)))).json.code).toBe("library_full");
  });
});

describe("the length limit (S-233, S-260) @E2E-316", () => {
  it("refuses a registration that is too long or does not say how long it is", async () => {
    const a = await mkAdmin();
    const long = await register(a, await upload(a, mp4(181)));
    expect([long.status, long.json.code]).toEqual([422, "video_too_long"]);
    const silent = await register(a, await upload(a, Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0isom", "latin1")), box("mdat", Buffer.from("no-moov-here"))])));
    expect([silent.status, silent.json.code]).toEqual([422, "length_unknown"]);
    process.env.MEDIA_VIDEO_MAX_SECONDS = "600";
    expect((await register(a, await upload(a, mp4(181)))).status).toBe(201);
  });

  it("reads the length of MP4 and WebM containers and nothing from broken ones", () => {
    expect(videoSeconds(mp4(12), "video/mp4")).toBe(12);
    const el = (id: number[], body: Buffer) => Buffer.concat([Buffer.from(id), Buffer.from([0x80 | body.length]), body]);
    const float = Buffer.alloc(8); float.writeDoubleBE(4500);
    const info = el([0x15, 0x49, 0xa9, 0x66], Buffer.concat([el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), el([0x44, 0x89], float)]));
    const webm = Buffer.concat([el([0x1a, 0x45, 0xdf, 0xa3], Buffer.from("x")), Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), info]);
    expect(videoSeconds(webm, "video/webm")).toBe(4.5);
    for (const junk of [Buffer.alloc(0), Buffer.from("garbage-garbage-garbage"), mp4(12).subarray(0, 40)]) {
      expect(videoSeconds(junk, "video/mp4")).toBeNull();
      expect(videoSeconds(junk, "video/webm")).toBeNull();
    }
  });
});
