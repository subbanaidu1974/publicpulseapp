import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { migrate, resetDbForTests, runErasureHooksAsync } from "../../server/civic/core";
import { createProfilePhotoRouter } from "../../server/civic/identity/profilePhoto";
import { clock, sweep } from "../../server/civic/issues/service";
import { issuesDb } from "../../server/civic/core/asyncBridge";

/** Optional profile photo (@E2E-281): owner only, replaced not stacked, scrubbed of metadata, kept while the account lives, gone with it. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "civic-photo-"));
process.env.CIVIC_MEDIA_DIR = dir;
process.env.CIVIC_PHOTO_MAX_BYTES = "4000";
let server: Server; let base = "";
const T0 = new Date("2026-03-01T10:00:00Z");

const seg = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = (pad = 100) => Buffer.concat([
  Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0")), seg(0xe1, Buffer.from("Exif\0\0SECRET-GPS-16.2400N-80.1500E")),
  seg(0xfe, Buffer.from("SECRET-COMMENT")), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(pad, 0x11), Buffer.from([0xff, 0xd9]),
]);
const files = () => fs.readdirSync(dir).filter((f) => f !== ".gitignore");

beforeAll(async () => {
  const app = express();
  app.use("/identity", createProfilePhotoRouter((req, res, next) => {
    const p = req.header("x-person");
    if (!p) return void res.status(401).json({ error: "auth" });
    req.person = { id: p, tier: "T1" }; next();
  }));
  server = app.listen(0); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/identity/photo`;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { resetDbForTests(); migrate(); clock.now = () => T0; for (const f of files()) fs.rmSync(path.join(dir, f)); });

const put = (who: string, body: Buffer, type = "image/jpeg") => fetch(base, { method: "PUT", headers: { "x-person": who, "content-type": type }, body });
const get = (who: string) => fetch(base, { headers: { "x-person": who } });

describe("profile photo", () => {
  it("is closed to a signed-out caller", async () => {
    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(base, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: jpeg() })).status).toBe(401);
  });

  it("stores the photo without its location and camera data, and only its owner can read it back", async () => {
    expect((await get("p1")).status).toBe(404); // none yet
    const r = await put("p1", jpeg());
    expect(r.status).toBe(200);
    const mine = await get("p1");
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("image/jpeg");
    expect(mine.headers.get("cache-control")).toMatch(/no-store/);
    const bytes = Buffer.from(await mine.arrayBuffer()).toString("latin1");
    expect(bytes).not.toMatch(/SECRET|Exif/);
    expect((await get("someone-else")).status).toBe(404);
    // at rest it is encrypted: the stored file holds neither the picture marker nor the secret
    const f = files(); expect(f).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, f[0])).toString("latin1")).not.toMatch(/SECRET|JFIF/);
  });

  it("a new photo replaces the old one instead of stacking, and delete removes it", async () => {
    await put("p1", jpeg(100)); await put("p1", jpeg(200));
    expect(files()).toHaveLength(1);
    expect(await issuesDb().get("SELECT COUNT(*) c FROM issue_media WHERE issue_id LIKE 'profile:%'")).toMatchObject({ c: 1 });
    const d = await fetch(base, { method: "DELETE", headers: { "x-person": "p1" } });
    expect(await d.json()).toMatchObject({ ok: true, removed: true });
    expect(files()).toEqual([]);
    expect((await get("p1")).status).toBe(404);
    expect(await (await fetch(base, { method: "DELETE", headers: { "x-person": "p1" } })).json()).toMatchObject({ removed: false });
  });

  it("refuses what is not a picture, and too large a picture, with the reason", async () => {
    const bad = await put("p1", Buffer.from("not an image at all"), "text/plain");
    expect(bad.status).toBe(415);
    const big = await put("p1", jpeg(6000));
    expect(big.status).toBe(413);
    expect((await big.json()).code).toBe("too_large");
    expect((await put("p1", Buffer.alloc(0))).status).toBe(400);
    expect(files()).toEqual([]);
  });

  it("is never attachable to a report, is kept past the normal media retention, and goes with the account", async () => {
    await put("p1", jpeg());
    expect((await sweep(new Date(T0.getTime() + 2 * 86400_000))).mediaPurged).toBe(0); // not purged as an unattached upload
    expect((await sweep(new Date(T0.getTime() + 400 * 86400_000))).mediaPurged).toBe(0); // nor when issue photos expire
    expect((await get("p1")).status).toBe(200);
    await runErasureHooksAsync("p1");
    expect(files()).toEqual([]);
    expect((await get("p1")).status).toBe(404);
  });
});
