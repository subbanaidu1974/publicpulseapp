import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { videoServing } from "../../server/civic/videocast";
import { contentDb, setContentDb } from "../../server/media/db";
import { createMediaStoreRouter } from "../../server/media/router";
import { setObjectStore } from "../../server/media/service";
import { decorate } from "../../server/media/videoServe";

/** Video serving is OFF unless MEDIA_VIDEO_SERVING=1 (wave 8 D3: range requests load whole files; fixed by S-303, switch still off by default). */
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-vdefault-"));
  delete process.env.MEDIA_VIDEO_SERVING;
  Object.assign(process.env, { MEDIA_UPLOADS_ENABLED: "1", MEDIA_STORE_DIR: root });
  setObjectStore(null);
});
afterEach(async () => { (await contentDb()).close(); setContentDb(null); setObjectStore(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

describe("video serving is off by default (S-260) @E2E-546", () => {
  it("with the switch unset the setting reads off, members' items get no captions or playback addresses, and no play or caption route exists", async () => {
    expect(videoServing()).toBe(false);
    const items = [{ id: "11111111-1111-4111-8111-111111111111", title_en: "x" }] as never[];
    expect(await decorate(items)).toBe(items); // returned as it came: not even copied
    for (const url of ["/play/1-aa/11111111-1111-4111-8111-111111111111/original", "/play/1-aa/11111111-1111-4111-8111-111111111111/captions-en.vtt", "/play/1-aa/11111111-1111-4111-8111-111111111111/360p/index.m3u8", "/admin/videos/11111111-1111-4111-8111-111111111111/captions"]) {
      const r = await fetch(base + "/api/v1/civic/media" + url);
      expect([401, 403, 404], url).toContain(r.status); // not served: never 200, never 206
    }
  });

  it("only the exact value 1 turns it on", () => {
    for (const v of ["", "0", "true", "yes", "on", " 1"]) { process.env.MEDIA_VIDEO_SERVING = v; expect(videoServing(), JSON.stringify(v)).toBe(false); }
    process.env.MEDIA_VIDEO_SERVING = "1";
    expect(videoServing()).toBe(true);
  });
});
