import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The daily copy of the newest encrypted backup set to a bucket (S-273): deploy/backup/copy-sets-to-bucket.sh with a stand-in for `docker`
 * (a folder plays the container) and a tiny S3-style server on THIS machine. It proves what is sent and in what order, not that Google's
 * bucket accepts it (that is the owner's first real run). Needs bash, curl 8 and openssl: on Windows the ones of Git.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";
const posix = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`) : p);
const curl8 = (() => { if (!bash) return false; const r = spawnSync(bash, ["-c", "curl --version | sed -n 's/^curl \\([0-9]*\\)\\..*/\\1/p' | head -n 1"], { encoding: "utf8" }); return Number(r.stdout.trim()) >= 8; })();

describe.skipIf(!bash || !curl8)("backup copy to a bucket @E2E-718", { timeout: 120_000 }, () => {
  let dir = "", server: http.Server, port = 0;
  const puts: { url: string; bytes: number }[] = [];
  const sizes = new Map<string, number>();
  const at = (...p: string[]) => path.join(dir, ...p);
  const stamp = (s: string) => ["audit", "identity", "issues", "survey"].map((k) => `civic-${s}.${k}.db.enc`).concat(`civic-${s}.manifest.json`);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "PUT") { let n = 0; req.on("data", (c: Buffer) => { n += c.length; }); req.on("end", () => { puts.push({ url, bytes: n }); sizes.set(url, n); res.writeHead(200).end(); }); return; }
      if (req.method === "HEAD") { const n = sizes.get(url); res.writeHead(n === undefined ? 404 : 200, n === undefined ? {} : { "Content-Length": String(n) }).end(); return; }
      res.writeHead(405).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-bucket-"));
    fs.mkdirSync(at("deploy", "backup"), { recursive: true });
    fs.mkdirSync(at("deploy", "mysql"), { recursive: true });
    fs.copyFileSync(path.join(root, "deploy", "backup", "copy-sets-to-bucket.sh"), at("deploy", "backup", "copy-sets-to-bucket.sh"));
    fs.copyFileSync(path.join(root, "deploy", "mysql", "copy-hook-s3.sh"), at("deploy", "mysql", "copy-hook-s3.sh"));
    fs.mkdirSync(at("container"));
    for (const s of ["20261216T010000Z", "20261217T010000Z"]) for (const f of stamp(s)) fs.writeFileSync(at("container", f), `${f} bytes`);
    fs.writeFileSync(at("container", "pre-migrate-2026-12-14T03-32-05-448Z.db"), "PLAIN DATABASE, must never be sent");
    // `docker exec C ls <dir>` lists the folder; `docker cp C:<path> <dest>` copies one file
    fs.writeFileSync(at("fake-docker.sh"), `#!/usr/bin/env bash
case "$1" in
  exec) ls "${posix(at("container"))}" ;;
  cp) cp "${posix(at("container"))}/$(basename "\${2#*:}")" "$3" ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(at("deploy", "backup", "bucket.env"), `S3_COPY_ENDPOINT='http://127.0.0.1:${port}'\nS3_COPY_BUCKET='test-bucket'\nS3_COPY_REGION='auto'\nS3_COPY_ACCESS_KEY='GOOGTESTACCESS'\nS3_COPY_SECRET_KEY='testsecret/with+chars'\n`, { mode: 0o600 });
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });

  // asynchronous: the bucket stand-in lives in this process and must be free to answer while the script runs
  const run = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(bash!, [posix(at("deploy", "backup", "copy-sets-to-bucket.sh")), ...args], { cwd: dir, env: { ...process.env, DOCKER: posix(at("fake-docker.sh")) } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c: Buffer) => { stdout += c; }); p.stderr.on("data", (c: Buffer) => { stderr += c; });
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });

  it("sends only the newest set, data files first and the manifest last, never a plain database, and records the success", async () => {
    const r = await run();
    expect(r.status, r.stderr).toBe(0);
    const sent = puts.map((p) => p.url);
    expect(sent).toHaveLength(5);
    expect(sent.every((u) => u.startsWith("/test-bucket/backups/sqlite/civic-20261217T010000Z/"))).toBe(true);
    expect(sent.at(-1)).toMatch(/manifest\.json$/);
    expect(sent.some((u) => u.includes("pre-migrate") || u.includes("20261216"))).toBe(false);
    expect(fs.readFileSync(at("deploy", "backup", "out", "BUCKET_LAST_SUCCESS"), "utf8")).toContain("civic-20261217T010000Z");
    expect((await run("check")).status).toBe(0);
    const again = await run();
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("already sent");
    expect(puts).toHaveLength(5);
  });

  it("fails loudly, records it, and the check then fails, when the bucket is unreachable", async () => {
    fs.rmSync(at("deploy", "backup", "out", "BUCKET_LAST_STAMP"), { force: true });
    fs.writeFileSync(at("deploy", "backup", "bucket.env"), "S3_COPY_ENDPOINT='http://127.0.0.1:1'\nS3_COPY_BUCKET='b'\nS3_COPY_REGION='auto'\nS3_COPY_ACCESS_KEY='a'\nS3_COPY_SECRET_KEY='s'\n", { mode: 0o600 });
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bucket copy FAILED");
    expect(fs.existsSync(at("deploy", "backup", "out", "BUCKET_FAILED"))).toBe(true);
    expect((await run("check")).status).toBe(1);
  });

  it("refuses to run without its settings file", async () => {
    fs.rmSync(at("deploy", "backup", "bucket.env"));
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("set-bucket-key.sh");
  });
});
