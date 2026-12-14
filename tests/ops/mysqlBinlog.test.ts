import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cutBinlog, parseUntil, report } from "../../deploy/mysql/binlog-cut.mjs";

/**
 * Binary log shipping and the point-in-time cut (S-273): deploy/mysql/binlog-cut.mjs on built events, and deploy/mysql/binlog-ship.sh with a
 * stand-in for `docker compose`. The replay itself needs a MySQL server: `deploy/mysql/drills/rehearse.sh pitr`.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";

const event = (type: number, body = Buffer.alloc(8), seconds = 0) => {
  const h = Buffer.alloc(19);
  h.writeUInt32LE(seconds, 0);
  h[4] = type;
  h.writeUInt32LE(19 + body.length, 9);
  return Buffer.concat([h, body]);
};
/** an anonymous GTID event carrying a commit time in microseconds */
const commit = (iso: string, second = false) => {
  const body = Buffer.alloc(60);
  const micros = Date.parse(iso) * 1000;
  body.writeUIntLE(micros % 2 ** 48, 42, 6);
  body[48] = Math.floor(micros / 2 ** 48) | (second ? 0x80 : 0);
  return event(34, body, Math.floor(micros / 1e6));
};
const binlog = (...events: Buffer[]) => Buffer.concat([Buffer.from([0xfe]), Buffer.from("bin"), event(15), ...events]);

describe("binlog-cut @E2E-501", () => {
  const first = commit("2026-12-14T10:00:00.500Z"), second = commit("2026-12-14T10:00:02.000Z", true);
  const log = binlog(first, event(2), second, event(2));
  const secondAt = log.length - second.length - 27;
  const written = "2026-12-14T10:00:02.000Z";

  it("stops before the first transaction committed at or after the moment, never inside one", () => {
    expect(report(cutBinlog(log, parseUntil("2026-12-14T10:00:01Z")))).toBe(`cut ${secondAt} 2026-12-14T10:00:00.500Z ${written}`);
    expect(report(cutBinlog(log, parseUntil("2026-12-14T10:00:02Z")))).toBe(`cut ${secondAt} 2026-12-14T10:00:00.500Z ${written}`);
    expect(report(cutBinlog(log, parseUntil("2026-12-14T15:30:02.001+05:30")))).toBe(`end ${log.length} ${written} ${written}`);
    expect(report(cutBinlog(log, parseUntil("latest")))).toBe(`end ${log.length} ${written} ${written}`);
    expect(report(cutBinlog(binlog(), parseUntil("latest")))).toBe("end 31 - -");
  });

  it("refuses a file that is cut short, a file that is not a binary log, and a time without a zone", () => {
    expect(() => cutBinlog(log.subarray(0, log.length - 3), Infinity)).toThrow("cut short");
    expect(() => cutBinlog(Buffer.from("CREATE TABLE t (i int);"), Infinity)).toThrow("not a MySQL binary log");
    for (const bad of ["2026-12-14T10:00:00", "yesterday", ""]) expect(() => parseUntil(bad)).toThrow("time with a zone");
  });

  it("works as a program given as text to node, the way pitr.sh runs it", () => {
    const code = fs.readFileSync(path.join(root, "deploy", "mysql", "binlog-cut.mjs"), "utf8");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", "latest"], { input: log, encoding: "utf8", env: { ...process.env, PP_BINLOG_CUT: "1" } });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(`end ${log.length} ${written} ${written}`);
  });
});

describe.skipIf(!bash)("binary log shipping @E2E-501", { timeout: 120_000 }, () => {
  let dir = "";
  const at = (...p: string[]) => path.join(dir, ...p);
  const out = () => fs.readdirSync(at("mysql", "binlogs")).filter((f) => f.endsWith(".enc")).sort();
  const run = (env: Record<string, string> = {}, ...args: string[]) =>
    spawnSync(bash!, ["mysql/binlog-ship.sh", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, DC: "bash fake-compose.sh", ...env } });
  const script = (name: string, body: string) => fs.writeFileSync(at(name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const uuid = "11111111-2222-3333-4444-555555555555";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-binlog-"));
    fs.mkdirSync(at("mysql", "secrets"), { recursive: true });
    fs.copyFileSync(path.join(root, "deploy", "mysql", "binlog-ship.sh"), at("mysql", "binlog-ship.sh"));
    fs.writeFileSync(at("mysql", "secrets", "backup.key"), "test-only-key\n");
    // a server with two closed logs and an open one that holds nothing yet
    script("fake-compose.sh", `q="\${@: -1}"
case "$q" in
  *server_uuid*) echo ${uuid} ;;
  "SHOW BINARY LOG STATUS") printf 'binlog.000003\\t158\\n' ;;
  "SHOW BINLOG EVENTS"*) printf 'a\\nb\\n' ;;
  "SHOW BINARY LOGS") printf 'binlog.000001\\nbinlog.000002\\nbinlog.000003\\n' ;;
  "FLUSH BINARY LOGS") echo flushed >>flushes ;;
  *) echo "events of $q" ;;
esac`);
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("encrypts every closed log once, leaves a quiet open log open, and records how far it is complete", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("exist on this server only");
    expect(out()).toEqual([`pp-binlog-${uuid}-binlog.000001.gz.enc`, `pp-binlog-${uuid}-binlog.000002.gz.enc`]);
    expect(fs.readFileSync(at("mysql", "binlogs", out()[0])).includes("events of")).toBe(false);
    expect(fs.existsSync(at("flushes"))).toBe(false);
    expect(run().stdout).toContain("0 new log(s)");
    expect(run({}, "check").status).toBe(0);
  });

  it("keeps a log whose copy failed, tries it again, and tells a person once, not every few minutes", () => {
    script("hook.sh", "exit 7");
    script("alert.sh", 'echo "$1" >>alerts');
    const env = { BACKUP_COPY_HOOK: "./hook.sh", BACKUP_ALERT_HOOK: "./alert.sh" };
    for (let i = 0; i < 2; i++) {
      const r = run(env);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("off-server copy of binlog.000001 failed");
    }
    expect(fs.readFileSync(at("alerts"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(out()).toEqual([]);
    expect(fs.readdirSync(at("mysql", "binlogs", "pending"))).toHaveLength(1);
    expect(run({}, "check").status).toBe(1);
    script("hook.sh", 'echo "$1" >>hook-got');
    const ok = run(env);
    expect(ok.status, ok.stderr).toBe(0);
    expect(fs.readFileSync(at("hook-got"), "utf8").trim().split("\n")).toHaveLength(2);
    expect(out()).toHaveLength(2);
    expect(fs.existsSync(at("mysql", "binlogs", "FAILED"))).toBe(false);
  });

  it("check fails when nothing was shipped or the last complete run is too old", () => {
    expect(run({}, "check").status).toBe(1);
    expect(run().status).toBe(0);
    const old = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(at("mysql", "binlogs", "LAST_SUCCESS"), old, old);
    expect(run({}, "check").stderr).toContain("more than 10 minutes");
  });
});
