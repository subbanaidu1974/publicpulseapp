import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The scheduled MySQL backup (S-273): deploy/mysql/backup-run.sh around the real dump.sh, with a stand-in for `docker compose` that prints
 * a small dump (or a broken one). Needs bash, openssl and gzip: on Windows the ones of Git.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";

describe.skipIf(!bash)("scheduled MySQL backup @E2E-501", { timeout: 120_000 }, () => {
  let dir = "";
  const at = (...p: string[]) => path.join(dir, ...p);
  const dumps = () => fs.readdirSync(at("mysql", "dumps")).filter((f) => f.endsWith(".enc")).sort();
  const run = (env: Record<string, string> = {}, ...args: string[]) =>
    spawnSync(bash!, ["mysql/backup-run.sh", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, DC: "bash fake-compose.sh", ...env } });
  const script = (name: string, body: string) => fs.writeFileSync(at(name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-backup-"));
    fs.mkdirSync(at("mysql", "secrets"), { recursive: true });
    for (const f of ["dump.sh", "backup-run.sh"]) fs.copyFileSync(path.join(root, "deploy", "mysql", f), at("mysql", f));
    fs.writeFileSync(at("mysql", "secrets", "backup.key"), "test-only-key\n");
    script("fake-compose.sh", 'echo "CREATE TABLE t (i int);"; echo "-- Dump completed on 2026-12-13"');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("writes one encrypted dump with closed permissions, records it, and says nothing left the server", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("exists on this server only");
    expect(dumps()).toHaveLength(1);
    expect(fs.readFileSync(at("mysql", "dumps", dumps()[0])).includes("CREATE TABLE")).toBe(false);
    expect(fs.readFileSync(at("mysql", "dumps", "LAST_SUCCESS"), "utf8")).toContain(dumps()[0]);
    if (process.platform !== "win32") {
      expect(fs.statSync(at("mysql", "dumps")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(at("mysql", "dumps", dumps()[0])).mode & 0o777).toBe(0o600);
    }
    expect(run({}, "check").status).toBe(0);
  });

  it("asks for the binary log position only where there is a binary log, so a dump works either way", () => {
    // the script dump.sh runs inside the database container, with stand-ins for mysql and mysqldump
    script("fake-compose.sh", 'export PATH="$PWD/bin:$PATH"; MYSQL_ROOT_PASSWORD=x; export MYSQL_ROOT_PASSWORD; while [ "$1" != sh ]; do shift; done; shift; exec sh "$@"');
    fs.mkdirSync(at("bin"));
    fs.writeFileSync(at("bin", "mysqldump"), '#!/bin/sh\necho "$@" >>args\necho "-- Dump completed"\n', { mode: 0o755 });
    for (const [logBin, asked] of [["1", true], ["0", false]] as const) {
      fs.writeFileSync(at("bin", "mysql"), `#!/bin/sh\ncase "$*" in *log_bin*) echo ${logBin} ;; *) echo 11111111-2222-3333-4444-555555555555 ;; esac\n`, { mode: 0o755 });
      fs.rmSync(at("args"), { force: true });
      const r = spawnSync(bash!, ["mysql/dump.sh"], { cwd: dir, encoding: "utf8", env: { ...process.env, DC: "bash fake-compose.sh" } });
      expect(r.status, r.stderr).toBe(0);
      expect(fs.readFileSync(at("args"), "utf8").includes("--source-data=2")).toBe(asked);
    }
  });

  it("fails the dump when the server cannot be asked whether it has a binary log", () => {
    script("fake-compose.sh", 'export PATH="$PWD/bin:$PATH"; MYSQL_ROOT_PASSWORD=x; export MYSQL_ROOT_PASSWORD; while [ "$1" != sh ]; do shift; done; shift; exec sh "$@"');
    fs.mkdirSync(at("bin"));
    fs.writeFileSync(at("bin", "mysqldump"), '#!/bin/sh\necho "-- Dump completed"\n', { mode: 0o755 });
    fs.writeFileSync(at("bin", "mysql"), '#!/bin/sh\ncase "$*" in *log_bin*) exit 1 ;; *) echo 11111111-2222-3333-4444-555555555555 ;; esac\n', { mode: 0o755 });
    const r = run();
    expect(r.status).not.toBe(0);
    expect(dumps()).toEqual([]);
  });

  it("keeps the newest BACKUP_KEEP dumps", () => {
    fs.mkdirSync(at("mysql", "dumps"));
    for (const day of ["01", "02", "03"]) fs.writeFileSync(at("mysql", "dumps", `pp-202601${day}T000000Z.sql.gz.enc`), "old");
    const r = run({ BACKUP_KEEP: "2" });
    expect(r.status, r.stderr).toBe(0);
    expect(dumps()).toHaveLength(2);
    expect(dumps()[0]).toBe("pp-20260103T000000Z.sql.gz.enc");
  });

  it("fails visibly on a dump that stops short or errors: no new file, older ones kept, cleared by the next good run", () => {
    fs.mkdirSync(at("mysql", "dumps"));
    fs.writeFileSync(at("mysql", "dumps", "pp-20260101T000000Z.sql.gz.enc"), "old");
    for (const body of ['echo "CREATE TABLE t (i int);"', 'echo "-- Dump completed"; exit 2']) {
      script("fake-compose.sh", body);
      const r = run({ BACKUP_KEEP: "1" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("mysql backup FAILED");
      expect(dumps()).toEqual(["pp-20260101T000000Z.sql.gz.enc"]);
      expect(fs.existsSync(at("mysql", "dumps", "FAILED"))).toBe(true);
      expect(fs.readdirSync(at("mysql", "dumps")).filter((f) => f.startsWith(".work"))).toEqual([]);
      expect(run({}, "check").status).toBe(1);
    }
    script("fake-compose.sh", 'echo "-- Dump completed"');
    expect(run().status).toBe(0);
    expect(fs.existsSync(at("mysql", "dumps", "FAILED"))).toBe(false);
  });

  it("gives the new file to the off-server hook, and a failing hook fails the run but keeps the dump", () => {
    script("hook.sh", 'echo "$1" > hook-got');
    expect(run({ BACKUP_COPY_HOOK: "./hook.sh" }).status).toBe(0);
    expect(fs.readFileSync(at("hook-got"), "utf8")).toContain(dumps()[0]);
    script("hook.sh", "exit 7");
    const r = run({ BACKUP_COPY_HOOK: "./hook.sh" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("copy hook failed");
    expect(dumps().length).toBeGreaterThan(0);
    expect(run({}, "check").status).toBe(1);
  });

  it("check fails when nothing was ever backed up or the last good backup is too old", () => {
    expect(run({}, "check").status).toBe(1);
    expect(run().status).toBe(0);
    const old = new Date(Date.now() - 40 * 3_600_000);
    fs.utimesSync(at("mysql", "dumps", "LAST_SUCCESS"), old, old);
    const r = run({}, "check");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("older than 36 hours");
  });
});

describe.skipIf(!bash)("backup alert hook and S3 copy hook @E2E-501", { timeout: 120_000 }, () => {
  let dir = "";
  const at = (...p: string[]) => path.join(dir, ...p);
  const run = (env: Record<string, string>, ...args: string[]) =>
    spawnSync(bash!, ["mysql/backup-run.sh", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, DC: "bash fake-compose.sh", ...env } });
  const script = (name: string, body: string) => fs.writeFileSync(at(name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const alerts = () => (fs.existsSync(at("alerts")) ? fs.readFileSync(at("alerts"), "utf8").trim().split("\n") : []);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-alert-"));
    fs.mkdirSync(at("mysql", "secrets"), { recursive: true });
    for (const f of ["dump.sh", "backup-run.sh", "copy-hook-s3.sh"]) fs.copyFileSync(path.join(root, "deploy", "mysql", f), at("mysql", f));
    fs.writeFileSync(at("mysql", "secrets", "backup.key"), "test-only-key\n");
    script("fake-compose.sh", 'echo "-- Dump completed on 2026-12-13"');
    script("alert.sh", 'echo "$1" >> alerts');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("is silent while all is well, and tells what failed on a failed run and a failed check", () => {
    const env = { BACKUP_ALERT_HOOK: "./alert.sh" };
    expect(run(env).status).toBe(0);
    expect(run(env, "check").status).toBe(0);
    expect(alerts()).toEqual([]);
    script("fake-compose.sh", "exit 2");
    expect(run(env).status).not.toBe(0);
    expect(run(env, "check").status).toBe(1);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[0]).toMatch(/FAILED on .+: the dump did not finish/);
    expect(alerts()[1]).toContain("the last run did not succeed");
  });

  it("keeps the result of the run when the alert hook itself fails", () => {
    script("fake-compose.sh", "exit 2");
    script("broken.sh", "exit 9");
    const r = run({ BACKUP_ALERT_HOOK: "./broken.sh" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the alert hook failed");
    expect(fs.existsSync(at("mysql", "dumps", "FAILED"))).toBe(true);
  });

  it("the S3 hook refuses plain http to another machine, a missing key and a key given twice, without repeating it", () => {
    fs.writeFileSync(at("f.enc"), "x");
    const hook = (env: Record<string, string>) => spawnSync(bash!, ["mysql/copy-hook-s3.sh", "f.enc"], { cwd: dir, encoding: "utf8", env: { ...process.env, S3_COPY_BUCKET: "b", S3_COPY_ENDPOINT: "https://s3.invalid", ...env } });
    expect(hook({ S3_COPY_ENDPOINT: "http://s3.invalid" }).stderr).toContain("must use https");
    expect(hook({}).stderr).toContain("S3_COPY_ACCESS_KEY is not set");
    const twice = hook({ S3_COPY_ACCESS_KEY: "SHOWNOT", S3_COPY_ACCESS_KEY_FILE: "f.enc" });
    expect(twice.status).not.toBe(0);
    expect(twice.stderr).toContain("both set");
    expect(twice.stderr).not.toContain("SHOWNOT");
  });
});
