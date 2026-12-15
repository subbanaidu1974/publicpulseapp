import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { admin, call, callRaw, draft, endWorld, freshWorld, openConsultation, startServer, stopServer } from "../civic/consultations/helpers";

/** The consultation audio If-None-Match compares a list of tags, and `*` (S-268, decision L5; RFC 9110 13.1.2). */
let dir = "";
beforeAll(startServer);
afterAll(stopServer);
beforeEach(async () => { await freshWorld(); dir = fs.mkdtempSync(path.join(os.tmpdir(), "consult-audio-tags-")); process.env.CONSULT_AUDIO_DIR = dir; });
afterEach(() => { endWorld(); delete process.env.CONSULT_AUDIO_DIR; fs.rmSync(dir, { recursive: true, force: true }); });

const ogg = (n = 4000) => { const b = Buffer.alloc(n, 7); b.write("OggS", 0, "latin1"); return b; };

describe("consultation audio validators", () => {
  it("@E2E-512 If-None-Match with one tag, a list holding it (strong or weak), or * is answered 304; another tag is answered 200", async () => {
    const d = draft();
    (d.clauses[0] as any).audio = [{ group: "farmers", file_id: "aud-001", duration_s: 42, status: "recorded" }];
    const { id, creator } = await openConsultation(d as any);
    const url = `/${id}/audio/upload?clause=1&group=farmers`;
    const play = `/${id}/clauses/1/audio/farmers`;
    expect((await callRaw(creator, "POST", url, ogg(), { "content-type": "audio/ogg" })).status).toBe(201);
    expect((await call(await admin(), "POST", `/${id}/audio/review`, { clause: 1, group: "farmers" })).status).toBe(200);
    const first = await callRaw(null, "GET", play);
    expect(first.status).toBe(200);
    const tag = first.headers.get("etag")!;
    expect(tag).toMatch(/^"[0-9a-f]{64}"$/);
    const inm = async (v: string) => (await callRaw(null, "GET", play, undefined, { "if-none-match": v })).status;
    expect(await inm(tag)).toBe(304);
    expect(await inm(`"nope", ${tag}`)).toBe(304);
    expect(await inm(`"nope",${tag} , "other"`)).toBe(304);
    expect(await inm(`W/${tag}`)).toBe(304);
    expect(await inm("*")).toBe(304);
    expect(await inm(`"nope", "other"`)).toBe(200);
    expect(await inm("")).toBe(200);
  });
});
