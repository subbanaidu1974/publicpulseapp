import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { createIssuesRouter } from "../../server/civic/issues/routes";
import { createProfilePhotoRouter } from "../../server/civic/identity/profilePhoto";
import { createApiRouter, loadDatasets } from "../../server/api";
import { residentUploadsEnabled } from "../../server/residentUploads";

// Owner decision 2026-12-22: nothing a resident uploads is kept unless RESIDENT_UPLOADS_ENABLED=1.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "civic-uploads-off-"));
const before = process.env.RESIDENT_UPLOADS_ENABLED;
let server: Server, base: string;
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x11, 0xff, 0xd9]);
const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.alloc(40, 1)]);
const files = () => fs.readdirSync(dir).length;
async function send(method: string, p: string, body: Buffer | string, type: string) {
  const r = await fetch(base + p, { method, headers: { "content-type": type }, body });
  return { status: r.status, body: (await r.json()) as any };
}

beforeAll(async () => {
  delete process.env.RESIDENT_UPLOADS_ENABLED;
  process.env.CIVIC_MEDIA_DIR = dir;
  resetDbForTests();
  await migrate();
  const auth: express.RequestHandler = (req, _res, next) => { req.person = { id: "p1" } as never; next(); };
  const app = express();
  app.use(express.json());
  app.use("/issues", createIssuesRouter(auth));
  app.use("/id", createProfilePhotoRouter(auth));
  app.use("/api/v1", createApiRouter(loadDatasets()));
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); if (before !== undefined) process.env.RESIDENT_UPLOADS_ENABLED = before; });

describe("resident uploads off (the default)", () => {
  it("is off unless set to 1", () => {
    expect(residentUploadsEnabled({})).toBe(false);
    expect(residentUploadsEnabled({ RESIDENT_UPLOADS_ENABLED: "0" })).toBe(false);
    expect(residentUploadsEnabled({ RESIDENT_UPLOADS_ENABLED: "1" })).toBe(true);
  });
  it("refuses issue photos, voice notes, profile photos and candidate photos, and keeps no file", async () => {
    for (const r of [
      await send("POST", "/issues/media", jpeg, "image/jpeg"),
      await send("POST", "/issues/media", wav, "audio/wav"),
      await send("PUT", "/id/photo", jpeg, "image/jpeg"),
      await send("POST", "/api/v1/photos/submissions", jpeg, "image/jpeg"),
    ]) expect([r.status, r.body.code]).toEqual([403, "uploads_disabled"]);
    expect(files()).toBe(0);
  });
  it("refuses a report that names an attachment", async () => {
    const r = await send("POST", "/issues", JSON.stringify({ category: "road", description_en: "pothole", photo_ref: "media:abc" }), "application/json");
    expect([r.status, r.body.code]).toEqual([403, "uploads_disabled"]);
  });
  it("still takes an officer applicant's letter, as a picture only", async () => {
    expect((await send("POST", "/issues/media?purpose=officer_letter", wav, "audio/wav")).status).not.toBe(201);
    expect(files()).toBe(0);
    expect((await send("POST", "/issues/media?purpose=officer_letter", jpeg, "image/jpeg")).status).toBe(201);
  });
  it("tells the pages so they can hide the controls", async () => {
    const r = await fetch(base + "/api/v1/data-status");
    expect((await r.json() as any).residentUploads).toBe(false);
  });
});
