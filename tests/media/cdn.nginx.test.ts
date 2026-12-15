import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getKeys, migrate, resetDbForTests } from "../../server/civic/core";
import { contentDb, setContentDb } from "../../server/media/db";
import { publicUrl, SIGN_BUCKET_MS } from "../../server/media/delivery";
import { LocalObjectStore } from "../../server/media/objectStore";
import { MediaRepo } from "../../server/media/repo";
import { createMediaStoreRouter } from "../../server/media/router";
import { setObjectStore } from "../../server/media/service";

/**
 * Signed-link expiry and cache headers THROUGH A STAND-IN CDN (S-261): the nginx image that is already on this machine, run as a caching proxy in
 * front of the app's own signed public links. It is a stand-in: no CDN provider is involved, and a real CDN's behaviour is not shown.
 * Skipped when docker or the image is absent, and when PP_DEV2_DOCKER is not "1" (docker is only used when the person running the tests says the
 * machine can take it). The container is named pp-dev2-nginx-<random> and is removed at the end.
 */
const IMAGE = "nginx:1.27-alpine";
const have = (): boolean => {
  if (process.env.PP_DEV2_DOCKER !== "1") return false;
  try { return spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 30_000 }).status === 0; } catch { return false; }
};
const READY = have();

describe.skipIf(!READY)("a caching proxy in front of signed public links (S-261) @E2E-550", () => {
  const name = "pp-dev2-nginx-" + crypto.randomBytes(4).toString("hex");
  let server: Server, dir = "", cdn = "", appPort = 0;
  const saved = { ...process.env };
  const key = "public/" + "0".repeat(64) + "-" + "c".repeat(32) + ".png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const store = () => new LocalObjectStore(process.env.MEDIA_STORE_DIR!, getKeys().hmac("media-url", "v1"));

  beforeAll(async () => {
    resetDbForTests(); migrate();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-nginx-"));
    process.env.MEDIA_STORE_DIR = path.join(dir, "store"); process.env.MEDIA_UPLOADS_ENABLED = "1";
    setObjectStore(null);
    const now = new Date().toISOString();
    await store().put(key, png);
    await new MediaRepo(await contentDb()).insertMigrated({ id: "c".repeat(32), owner_id: "x", purpose: "source_logo", content_type: "image/png", size_bytes: png.length, sha256: crypto.createHash("sha256").update(png).digest("hex"), owner_item: null, object_key: key, created_at: now, completed_at: now, retention_until: null, source_ref: "test:cdn" });
    const app = express();
    app.use("/api/v1/civic/media", createMediaStoreRouter());
    server = app.listen(0, "0.0.0.0"); await new Promise((r) => server.once("listening", r));
    appPort = (server.address() as AddressInfo).port;
    const conf = path.join(dir, "nginx.conf");
    fs.writeFileSync(conf, `events {}\nhttp {\n  proxy_cache_path /tmp/c levels=1 keys_zone=z:1m;\n  server {\n    listen 80;\n    location / {\n      proxy_pass http://host.docker.internal:${appPort};\n      proxy_cache z;\n      add_header X-Cache-Status $upstream_cache_status always;\n    }\n  }\n}\n`);
    execFileSync("docker", ["run", "-d", "--name", name, "-p", "127.0.0.1:0:80", "--add-host", "host.docker.internal:host-gateway", "-v", `${conf.replace(/\\/g, "/")}:/etc/nginx/nginx.conf:ro`, IMAGE], { stdio: "ignore", timeout: 60_000 });
    const port = execFileSync("docker", ["port", name, "80/tcp"], { encoding: "utf8" }).trim().split("\n")[0].split(":").pop();
    cdn = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) { try { await fetch(cdn + "/"); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  }, 120_000);
  afterAll(async () => {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 60_000 });
    server?.close(); (await contentDb()).close(); setContentDb(null); setObjectStore(null);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  const via = async (url: string) => fetch(cdn + url.replace(/^https?:\/\/[^/]+/, ""));
  const link = async (now = new Date()) => (await publicUrl(store(), key, "image/png", now))!;

  it("the same signed link is handed out all hour, is cached after the first request, and keeps its immutable cache header", async () => {
    const now = new Date();
    expect(await link(now)).toBe(await link(new Date(now.getTime() + 1000))); // within one hour bucket: one address, so a cache can hold it
    const a = await via(await link());
    expect([a.status, a.headers.get("x-cache-status")]).toEqual([200, "MISS"]);
    expect(a.headers.get("cache-control")).toMatch(/^public, max-age=\d+, immutable$/);
    expect(a.headers.get("etag")).toBe(`"${crypto.createHash("sha256").update(png).digest("hex")}"`);
    expect(Buffer.from(await a.arrayBuffer())).toEqual(png);
    const b = await via(await link());
    expect([b.status, b.headers.get("x-cache-status")]).toEqual([200, "HIT"]); // served by the proxy without the app
  });

  it("a link whose time has passed, or whose signature was changed, is refused through the proxy and is not kept", async () => {
    const old = await link(new Date(Date.now() - 3 * 3_600_000)); // signed for a bucket three hours ago: expired
    const e = await via(old);
    expect(e.status).toBe(403);
    expect((await e.json()).code).toBe("link_expired");
    expect((await via(old)).headers.get("x-cache-status")).not.toBe("HIT");
    const tampered = (await link()).replace(/sig=[^&]+/, "sig=AAAA");
    const t = await via(tampered);
    expect(t.status).toBe(403);
    expect((await t.json()).code).toBe("bad_signature");
    expect(SIGN_BUCKET_MS).toBe(3_600_000);
  });
});
