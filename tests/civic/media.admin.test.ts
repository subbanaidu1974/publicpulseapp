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
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { mkAdmin, mkPerson, type Admin } from "./notify/helpers";
import { auditDb } from "../../server/civic/core/asyncBridge";

/** Admin media API v2 (S-269): library videos held by the store, with the existing two-person approval, a second factor and audit. */
let server: Server;
let origin = "";
let dir = "";
const saved = { ...process.env };

beforeAll(async () => {
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  const app = express();
  app.use("/api/v1/civic/media", createMediaStoreRouter());
  app.use("/api/v1/civic/videocast", videocastRouter);
  app.use((_req, res) => { res.status(404).json({ error: "fell through" }); });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); process.env = saved; });
beforeEach(() => {
  resetDbForTests(); migrate();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-admin-"));
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  process.env.MEDIA_STORE_DIR = dir;
  process.env.CIVIC_TOTP_WINDOW = "60";
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); });

const mp4 = (n: number): Buffer => Buffer.concat([Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isomiso2\0\0\x0b\xc0mdat", "latin1"), Buffer.alloc(3000, n)]);
async function call(method: string, p: string, who?: { token: string; code?: () => string }, body?: unknown, extra: Record<string, string> = {}, mfa = false) {
  const r = await fetch(origin + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { authorization: "Bearer " + who.token } : {}), ...((mfa || (method === "POST" && p.startsWith(V + "/admin"))) && who?.code ? { "x-totp-code": who.code() } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let json: Record<string, any> = {};
  try { json = JSON.parse(buf.toString("utf8")); } catch { /* bytes */ }
  return { status: r.status, headers: r.headers, json, buf };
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
const register = (a: Admin, media_id: string, extra: Record<string, unknown> = {}) => call("POST", M + "/admin/library-videos", a, { media_id, ...TEXT, ...extra }, {}, true);
const auditActions = async (): Promise<string[]> => (await auditDb().all("SELECT action FROM audit_log") as { action: string }[]).map((r) => r.action);

describe("admin library videos (S-269) @E2E-399", () => {
  it("only an admin with a valid second factor registers a ready video upload; the broadcast rules still apply", async () => {
    const a = await mkAdmin(), user = await mkPerson();
    const id = await uploadVideo(a);
    expect((await call("POST", M + "/admin/library-videos", undefined, { media_id: id, ...TEXT })).status).toBe(401);
    expect((await call("POST", M + "/admin/library-videos", user, { media_id: id, ...TEXT }, {}, true)).status).toBe(403);
    const noCode = await call("POST", M + "/admin/library-videos", a, { media_id: id, ...TEXT });
    expect([noCode.status, noCode.json.code]).toEqual([403, "mfa_required"]);
    expect((await call("POST", M + "/admin/library-videos", a, { media_id: id, ...TEXT }, { "x-totp-code": "000000" })).json.code).toBe("mfa_invalid");
    expect((await register(a, id, { confirm_rights: false })).json.code).toBe("confirm_required");
    expect((await register(a, id, { title_en: "x" })).status).toBe(400);
    expect((await register(a, "z".repeat(32))).json.code).toBe("invalid_media_id");
    expect((await register(a, "a".repeat(32))).json.code).toBe("not_found");
    const ok = await register(a, id);
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ media_id: id, status: "pending" });
    expect((await register(a, id)).json.code).toBe("already_registered");
    expect(await auditActions()).toContain("media.library.register");

    // A file that is not ready, or not a video, cannot be registered.
    const pending = await call("POST", M + "/uploads", a, { purpose: "video", filename: "v.mp4", content_type: "video/mp4", size_bytes: 10, sha256: "a".repeat(64) });
    expect((await register(a, pending.json.upload_id)).json.code).toBe("not_ready");
    const photoOwner = await mkPerson();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 10, 8, 0, 16, 0, 16, 1, 1, 0x11, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("x"), Buffer.from([0xff, 0xd9])]);
    const t = await call("POST", M + "/uploads", photoOwner, { purpose: "issue_photo", filename: "p.jpg", content_type: "image/jpeg", size_bytes: jpeg.length, sha256: crypto.createHash("sha256").update(jpeg).digest("hex") });
    await fetch(origin + t.json.url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(jpeg) });
    await call("POST", `${M}/uploads/${t.json.upload_id}/complete`, photoOwner);
    expect((await register(a, t.json.upload_id)).json.code).toBe("not_a_video");
  });

  it("members see nothing until a DIFFERENT admin approves; then they can play it with ranges, and a recall ends it", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), member = await mkPerson();
    const id = await uploadVideo(a);
    const v = (await register(a, id)).json.video_id as string;
    expect((await call("GET", `${M}/${id}/content`, member)).status).toBe(403);
    expect((await call("GET", V + "/", member)).json.items).toEqual([]);
    expect((await call("POST", `${V}/admin/${v}/approve`, a)).json.code).toBe("same_person");
    expect((await call("POST", `${V}/admin/${v}/approve`, b)).status).toBe(200);

    const live = (await call("GET", V + "/", member)).json.items;
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ id: v, kind: "video", library: true, media_url: `${M}/${id}/content` });
    const whole = await call("GET", `${M}/${id}/content`, member);
    expect([whole.status, whole.headers.get("content-type"), whole.headers.get("accept-ranges"), whole.buf.length]).toEqual([200, "video/mp4", "bytes", mp4(1).length]);
    const part = await call("GET", `${M}/${id}/content`, member, undefined, { range: "bytes=0-9" });
    expect([part.status, part.headers.get("content-range"), part.buf.length]).toEqual([206, `bytes 0-9/${mp4(1).length}`, 10]);
    expect((await call("GET", `${M}/${id}/content`, member, undefined, { range: "bytes=99999-" })).status).toBe(416);
    expect((await call("GET", `${M}/${id}/content`)).status).toBe(401);

    expect((await call("POST", `${V}/admin/${v}/recall`, b, { note: "wrong clip" })).status).toBe(200);
    expect((await call("GET", `${M}/${id}/content`, member)).status).toBe(403);
    expect((await call("GET", `${M}/${id}/content`, a)).status).toBe(200); // an admin can still look at it
  });

  it("lists with paging and says whose items are whose; the processing state is a field, with no transcoder to change it", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), user = await mkPerson();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) { const media = await uploadVideo(a, n); ids.push((await register(a, media, { title_en: "Explainer number " + n })).json.video_id); }
    expect((await call("GET", M + "/admin/library-videos", user)).status).toBe(403);
    const first = await call("GET", M + "/admin/library-videos?limit=2", a);
    expect(first.status).toBe(200);
    expect(first.json.items).toHaveLength(2);
    expect(first.json.items[0]).toMatchObject({ status: "pending", media_state: "ready", content_type: "video/mp4", transcode_state: "queued", transcode_error: null, replaces: null, mine: true, size_bytes: mp4(1).length });
    const second = await call("GET", `${M}/admin/library-videos?limit=2&cursor=${first.json.next_cursor}`, b);
    expect(second.json.items).toHaveLength(1);
    expect(second.json.next_cursor).toBeNull();
    expect(second.json.items[0].mine).toBe(false);
    expect([...first.json.items, ...second.json.items].map((x: { video_id: string }) => x.video_id).sort()).toEqual([...ids].sort());
    for (const bad of ["limit=0", "limit=x", "limit=500"]) expect((await call("GET", `${M}/admin/library-videos?${bad}`, a)).json.code).toBe("invalid_limit");
    expect((await call("GET", `${M}/admin/library-videos?cursor=nonsense`, a)).json.code).toBe("invalid_cursor");

    const t = await call("GET", `${M}/admin/videos/${ids[0]}/transcode`, a);
    expect(t.json).toEqual({ video_id: ids[0], media_id: expect.any(String), transcode_state: "queued", transcode_error: null, renditions: [], poster: false, transcoder: "not_configured", transcoder_real: false, original_playable: true });
    expect((await call("GET", `${M}/admin/videos/${ids[0]}/transcode`, user)).status).toBe(403);
    expect((await call("GET", `${M}/admin/videos/00000000-0000-4000-8000-000000000000/transcode`, a)).status).toBe(404);
    expect((await call("GET", `${M}/admin/videos/not-an-id/transcode`, a)).json.error).toBe("fell through");
  });

  it("a replacement is a new pending item that needs its own approval; the old one stays until it is taken down", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), member = await mkPerson();
    const oldMedia = await uploadVideo(a, 1), newMedia = await uploadVideo(a, 2);
    const old = (await register(a, oldMedia)).json.video_id as string;
    await call("POST", `${V}/admin/${old}/approve`, b);
    const noConfirm = await call("POST", `${M}/admin/library-videos/${old}/replace`, a, { media_id: newMedia }, {}, true);
    expect([noConfirm.status, noConfirm.json.code]).toEqual([400, "confirm_required"]);
    expect((await call("POST", `${M}/admin/library-videos/${old}/replace`, a, { media_id: newMedia, confirm_neutral: true, confirm_rights: true }, {})).json.code).toBe("mfa_required");
    const r = await call("POST", `${M}/admin/library-videos/${old}/replace`, a, { media_id: newMedia, confirm_neutral: true, confirm_rights: true }, {}, true);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ media_id: newMedia, status: "pending", replaces: old });
    expect((await call("GET", `${M}/${newMedia}/content`, member)).status).toBe(403); // not approved
    expect((await call("GET", `${M}/${oldMedia}/content`, member)).status).toBe(200); // the old one is untouched
    const list = (await call("GET", M + "/admin/library-videos", a)).json.items;
    expect(list.find((x: { video_id: string }) => x.video_id === r.json.video_id)).toMatchObject({ replaces: old, title_en: TEXT.title_en });
    expect((await call("POST", `${M}/admin/library-videos/${old}/replace`, a, { media_id: oldMedia, confirm_neutral: true, confirm_rights: true }, {}, true)).json.code).toBe("already_registered");
    expect((await call("POST", `${M}/admin/library-videos/00000000-0000-4000-8000-000000000000/replace`, a, { media_id: newMedia }, {}, true)).status).toBe(404);
  });

  it("a takedown recalls the item and makes the file unreadable at once; the bytes go after the window, or now when asked", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), member = await mkPerson();
    const m1 = await uploadVideo(a, 1), m2 = await uploadVideo(a, 2);
    const v1 = (await register(a, m1)).json.video_id as string, v2 = (await register(a, m2)).json.video_id as string;
    await call("POST", `${V}/admin/${v1}/approve`, b);
    expect((await call("POST", `${M}/admin/library-videos/${v1}/takedown`, a, { note: "wrong clip" })).json.code).toBe("mfa_required");
    expect((await call("POST", `${M}/admin/library-videos/${v1}/takedown`, member, {}, {}, true)).status).toBe(403);
    const t1 = await call("POST", `${M}/admin/library-videos/${v1}/takedown`, a, { note: "wrong clip" }, {}, true);
    expect(t1.json).toEqual({ video_id: v1, media_id: m1, purged: false });
    expect((await call("GET", V + "/", member)).json.items).toEqual([]);
    expect((await call("GET", `${M}/${m1}/content`, member)).status).toBe(404);
    expect((await call("GET", `${M}/${m1}/content`, a)).status).toBe(404);
    const repo = new MediaRepo(await contentDb());
    expect((await repo.get(m1))!.state).toBe("deleted");
    expect(fs.existsSync(path.join(dir, "private", m1))).toBe(true); // kept for the recovery window

    // A waiting item is refused rather than recalled, and purge_now removes the bytes and the rows.
    const t2 = await call("POST", `${M}/admin/library-videos/${v2}/takedown`, a, { purge_now: true }, {}, true);
    expect(t2.json).toEqual({ video_id: v2, media_id: m2, purged: true });
    expect(fs.existsSync(path.join(dir, "private", m2))).toBe(false);
    expect(await repo.get(m2)).toBeUndefined();
    expect((await call("GET", `${M}/admin/videos/${v2}/transcode`, a)).status).toBe(404);
    expect((await call("POST", `${M}/admin/library-videos/${v2}/takedown`, a, {}, {}, true)).status).toBe(404);
    expect(await auditActions()).toEqual(expect.arrayContaining(["media.library.takedown", "media.delete", "media.purged", "videocast.recall", "videocast.reject"]));
  });

  it("deleting the file of a listed library video is refused, so no item is left pointing at nothing", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), member = await mkPerson();
    const id = await uploadVideo(a, 7);
    const v = (await register(a, id)).json.video_id as string;
    const del = () => call("DELETE", `${M}/${id}`, a);
    expect([(await del()).status, (await del()).json.code]).toEqual([409, "library_video_in_use"]); // waiting for approval
    await call("POST", `${V}/admin/${v}/approve`, b);
    expect((await del()).json.code).toBe("library_video_in_use"); // live
    expect((await call("DELETE", `${M}/${id}`, member)).status).toBe(404); // a member learns nothing
    expect((await call("GET", V + "/", member)).json.items).toHaveLength(1);
    expect((await call("GET", `${M}/${id}/content`, member)).status).toBe(200);
    // Once the item is recalled, nothing lists the file and it may be deleted directly.
    expect((await call("POST", `${V}/admin/${v}/recall`, a, {})).status).toBe(200);
    expect((await del()).status).toBe(204);
  });
});
