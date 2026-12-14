import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { setMediaScanner } from "../../server/civic/issues/media";
import { ClamdScanner, parseClamdAddress, scannerFromEnv } from "../../server/media/clamd";
import { contentDb, setContentDb } from "../../server/media/db";
import { completeUpload, createUpload, receiveUpload } from "../../server/media/service";
import { MediaRepo } from "../../server/media/repo";
import { mkPerson } from "./notify/helpers";

/** The clamd INSTREAM adapter (S-258) against a fake daemon on localhost. No real virus scanner is involved. */
type Mode = "answer" | "silent" | "hangup" | "garbage" | "limit" | "partial";
let mode: Mode = "answer";
let fake: net.Server;
let port = 0;
const received: Buffer[] = [];
const BAD = "PP-FAKE-VIRUS-MARKER";

beforeAll(async () => {
  fake = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const head = "zINSTREAM\0";
      if (buf.length < head.length) return;
      if (buf.subarray(0, head.length).toString("latin1") !== head) return void socket.end("UNKNOWN COMMAND\0");
      const parts: Buffer[] = [];
      for (let at = head.length; at + 4 <= buf.length; ) {
        const n = buf.readUInt32BE(at);
        if (n === 0) {
          const file = Buffer.concat(parts);
          received.push(file);
          if (mode === "silent") return;
          if (mode === "hangup") return void socket.destroy();
          if (mode === "garbage") return void socket.end("hello\0");
          if (mode === "limit") return void socket.end("INSTREAM size limit exceeded. ERROR\0");
          if (mode === "partial") return void socket.end("stream: OK"); // no terminator: cut off
          return void socket.end(file.includes(BAD) ? "stream: Pp.Test-Signature FOUND\0" : "stream: OK\0");
        }
        if (at + 4 + n > buf.length) return;
        parts.push(buf.subarray(at + 4, at + 4 + n));
        at += 4 + n;
      }
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  port = (fake.address() as AddressInfo).port;
});
afterAll(() => { fake.close(); });
beforeEach(() => { mode = "answer"; received.length = 0; });

const ctx = { kind: "photo" as const, mime: "image/jpeg" };
const scanner = (timeoutMs = 2000, p = port) => new ClamdScanner({ host: "127.0.0.1", port: p }, timeoutMs);

describe("clamd INSTREAM adapter @E2E-339", () => {
  it("sends the whole file in chunks and passes only a clean answer", async () => {
    const big = Buffer.from(Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, i) => i % 251)); // fixed bytes: random ones can spell a pattern the built-in check refuses
    expect(await scanner().scan(big, ctx)).toEqual({ ok: true });
    expect(received[0].equals(big)).toBe(true);
    expect(await scanner().scan(Buffer.from("xx " + BAD), ctx)).toEqual({ ok: false, reason: "virus_found" });
  });

  it("the built-in checks still apply in front of clamd", async () => {
    expect(await scanner().scan(Buffer.from("<script>alert(1)</script>"), ctx)).toEqual({ ok: false, reason: "embedded_script" });
    expect(received).toEqual([]);
  });

  it("fails closed: silence, hang-up, garbage, the size limit, a cut-off reply, no daemon and no address all throw", async () => {
    for (const m of ["silent", "hangup", "garbage", "limit", "partial"] as const) {
      mode = m;
      await expect(scanner(300).scan(Buffer.from("clean"), ctx), m).rejects.toThrow(/virus scanner/);
    }
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const free = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    await expect(scanner(1000, free).scan(Buffer.from("clean"), ctx)).rejects.toThrow(/virus scanner/);
    await expect(new ClamdScanner(null).scan(Buffer.from("clean"), ctx)).rejects.toThrow(/not configured/);
  });

  it("is chosen by MEDIA_SCANNER; an unknown name stops the server, a bad address refuses every file", async () => {
    expect(scannerFromEnv({})).toBeNull();
    expect(() => scannerFromEnv({ MEDIA_SCANNER: "clam" })).toThrow(/MEDIA_SCANNER/);
    await expect(scannerFromEnv({ MEDIA_SCANNER: "clamd", MEDIA_CLAMD_ADDR: "nonsense" })!.scan(Buffer.from("x"), ctx)).rejects.toThrow();
    expect(await scannerFromEnv({ MEDIA_SCANNER: "clamd", MEDIA_CLAMD_ADDR: `127.0.0.1:${port}` })!.scan(Buffer.from("x"), ctx)).toEqual({ ok: true });
    expect(parseClamdAddress("/run/clamav/clamd.ctl")).toEqual({ path: "/run/clamav/clamd.ctl" });
    expect(parseClamdAddress("[::1]:3310")).toEqual({ host: "::1", port: 3310 });
    expect(parseClamdAddress("host:70000")).toBeNull();
  });
});

describe("an upload with clamd installed @E2E-339", () => {
  let dir = "";
  const saved = { ...process.env };
  beforeEach(() => {
    resetDbForTests(); migrate();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-clamd-"));
    process.env.MEDIA_UPLOADS_ENABLED = "1";
    process.env.MEDIA_STORE_DIR = dir;
    setMediaScanner(scanner(500));
  });
  afterEach(async () => { setMediaScanner(null); (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved }; });

  async function upload(tail: string) {
    const p = await mkPerson();
    const file = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("scan-" + tail), Buffer.from([0xff, 0xd9])]);
    const t = await createUpload({ id: p.id, isAdmin: false, isReviewer: false }, { purpose: "issue_photo", filename: "a.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") });
    const u = new URL(t.url, "http://x");
    await receiveUpload({ key: u.searchParams.get("key")!, method: "PUT", exp: Number(u.searchParams.get("exp")), size: file.length, type: "image/jpeg" }, file, "image/jpeg");
    return { person: p.id, id: t.upload_id };
  }
  const state = async (id: string) => (await new MediaRepo(await contentDb()).get(id))!.state;

  it("refuses an infected file, and leaves the upload pending (nothing readable) while the scanner is down", async () => {
    const bad = await upload(BAD);
    await expect(completeUpload(bad.person, bad.id)).rejects.toMatchObject({ status: 422, extra: { code: "scan_rejected" } });
    expect(await state(bad.id)).toBe("rejected");

    const good = await upload("fine");
    mode = "silent";
    await expect(completeUpload(good.person, good.id)).rejects.toMatchObject({ status: 503, extra: { code: "scanner_unavailable" } });
    expect(await state(good.id)).toBe("pending");
    mode = "answer";
    expect(await completeUpload(good.person, good.id)).toMatchObject({ state: "ready" });
  });
});
