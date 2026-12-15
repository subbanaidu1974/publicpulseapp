import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The timer installer and the backup age check of the MySQL backup (S-273): deploy/mysql/install-timers.sh and backup-age.sh. Needs bash (on Windows
 * the one of Git). `systemctl` is a stand-in that records what it was asked to do, so nothing here touches this machine's services.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";
const posix = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1") : p);

describe.skipIf(!bash)("timer installer @E2E-516", { timeout: 60_000 }, () => {
  let dir = "", units = "", log = "";
  const run = (...args: string[]) => spawnSync(bash!, [posix(path.join(root, "deploy/mysql/install-timers.sh")), ...args], {
    cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${posix(path.join(dir, "bin"))}:${process.env.PATH}` },
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-timers-"));
    units = path.join(dir, "units");
    log = path.join(dir, "systemctl.log");
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "systemctl"), `#!/bin/sh\necho "$@" >>"${posix(log)}"\n`, { mode: 0o755 });
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("a dry run prints every step and changes nothing: no folder, no file, no systemctl call", () => {
    const r = run("--dry-run", "--unit-dir", posix(units));
    expect(r.status, r.stderr).toBe(0);
    for (const f of ["pp-mysql-backup.timer", "pp-mysql-backup-check.timer", "pp-mysql-binlog.timer", "pp-mysql-backup.service"]) expect(r.stdout).toContain(f);
    expect(r.stdout).toMatch(/\[dry run, nothing changed\] systemctl enable --now/);
    expect(r.stdout).toMatch(/no BACKUP_COPY_HOOK means no copy leaves this server/);
    expect(fs.existsSync(units)).toBe(false);
    expect(fs.existsSync(log)).toBe(false);
  });

  it("with no option at all it is also a dry run", () => {
    const r = run("--unit-dir", posix(units));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/dry run/);
    expect(fs.existsSync(units)).toBe(false);
    expect(fs.existsSync(log)).toBe(false);
  });

  it("refuses an unknown option", () => {
    const r = run("--now");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown option/);
  });

  it("with --yes into a throw-away folder it copies the seven units with the app folder replaced, and with --remove takes them away", () => {
    const app = path.join(dir, "app");
    fs.mkdirSync(path.join(app, "deploy", "mysql"), { recursive: true });
    const r = run("--yes", "--no-systemctl", "--unit-dir", posix(units), "--app-dir", posix(app));
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readdirSync(units).sort()).toHaveLength(7);
    const svc = fs.readFileSync(path.join(units, "pp-mysql-backup.service"), "utf8");
    expect(svc).toContain(posix(app));
    expect(svc).not.toContain("/opt/apps/people-pulse");
    expect(fs.existsSync(log)).toBe(false); // --no-systemctl
    const rm = run("--remove", "--yes", "--no-systemctl", "--unit-dir", posix(units));
    expect(rm.status, rm.stderr).toBe(0);
    expect(fs.readdirSync(units)).toEqual([]);
  });
});

describe.skipIf(!bash)("backup age check @E2E-517", { timeout: 120_000 }, () => {
  let dir = "";
  const at = (...p: string[]) => path.join(dir, ...p);
  const script = (name: string, body: string) => fs.writeFileSync(at(name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, DC: "bash fake-compose.sh", ...extra });
  const age = (extra: Record<string, string> = {}) => spawnSync(bash!, ["mysql/backup-age.sh"], { cwd: dir, encoding: "utf8", env: env(extra) });
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d+Z$/, "Z");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-age-"));
    fs.mkdirSync(at("mysql", "secrets"), { recursive: true });
    for (const f of ["dump.sh", "backup-run.sh", "backup-age.sh"]) fs.copyFileSync(path.join(root, "deploy", "mysql", f), at("mysql", f));
    fs.writeFileSync(at("mysql", "secrets", "backup.key"), "test-only-key\n");
    script("fake-compose.sh", 'echo "CREATE TABLE t (i int);"; echo "-- Dump completed on 2026-12-13"');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("passes on a backup that has just been made, and prints the age of the backup and of the shipped log", () => {
    const made = spawnSync(bash!, ["mysql/backup-run.sh"], { cwd: dir, encoding: "utf8", env: env() });
    expect(made.status, made.stderr).toBe(0);
    // the log shipper needs mysqlbinlog and a database; its record is written the way binlog-ship.sh writes it (a stand-in for this test)
    fs.mkdirSync(at("mysql", "binlogs"));
    fs.writeFileSync(at("mysql", "binlogs", "LAST_SUCCESS"), `${iso(60_000)} mysql/binlogs/pp-binlog-1-bin.000007.gz.enc\n`);
    const r = age();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/last backup: last ok \S+, [01] minutes ago \(limit 36 hours\)/);
    expect(r.stdout).toMatch(/last shipped log: last ok \S+, [0-2] minutes ago \(limit 10 minutes\)/);
  });

  it("fails on a backup older than its limit, and on a log older than its limit", () => {
    fs.mkdirSync(at("mysql", "dumps"));
    fs.mkdirSync(at("mysql", "binlogs"));
    fs.writeFileSync(at("mysql", "dumps", "LAST_SUCCESS"), `${iso(40 * 3600_000)} mysql/dumps/pp-x.sql.gz.enc\n`);
    fs.writeFileSync(at("mysql", "binlogs", "LAST_SUCCESS"), `${iso(60_000)} x\n`);
    let r = age();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/last backup: .*OLDER than the limit of 36 hours/);
    expect(r.stdout).toMatch(/last shipped log: last ok/);
    fs.writeFileSync(at("mysql", "dumps", "LAST_SUCCESS"), `${iso(3600_000)} x\n`);
    fs.writeFileSync(at("mysql", "binlogs", "LAST_SUCCESS"), `${iso(30 * 60_000)} x\n`);
    r = age();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/last shipped log: .*OLDER than the limit of 10 minutes/);
    expect(age({ BINLOG_MAX_AGE_MINUTES: "60" }).status).toBe(0); // the limit is a setting
  });

  it("fails when nothing is recorded, when the last run failed, and for a time it cannot read", () => {
    let r = age();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/no successful run is recorded/);
    fs.mkdirSync(at("mysql", "dumps"));
    fs.mkdirSync(at("mysql", "binlogs"));
    fs.writeFileSync(at("mysql", "dumps", "LAST_SUCCESS"), `${iso(1000)} x\n`);
    fs.writeFileSync(at("mysql", "binlogs", "LAST_SUCCESS"), `${iso(1000)} x\n`);
    expect(age().status).toBe(0);
    fs.writeFileSync(at("mysql", "dumps", "FAILED"), "2026-12-15T00:00:00Z the dump did not finish\n");
    r = age();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/the last run FAILED/);
    fs.rmSync(at("mysql", "dumps", "FAILED"));
    fs.writeFileSync(at("mysql", "binlogs", "LAST_SUCCESS"), "not-a-time x\n");
    r = age();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/cannot read the time/);
  });
});
