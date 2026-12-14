import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * deploy/mysql/rotate-password.sh (S-272): which files get the new password, with a stand-in for `docker compose` that records the SQL.
 * The statements themselves are rehearsed against MySQL by deploy/mysql/drills/rehearse.sh.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";
const OLD = "a".repeat(48);

describe.skipIf(!bash)("database password rotation script @E2E-312", { timeout: 120_000 }, () => {
  let dir = "";
  const at = (...p: string[]) => path.join(dir, "deploy", ...p);
  const read = (f: string) => fs.readFileSync(at(f), "utf8");
  const value = (f: string, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(read(f))?.[1];
  const run = (...args: string[]) => spawnSync(bash!, ["mysql/rotate-password.sh", ...args], { cwd: at(), encoding: "utf8", env: { ...process.env, DC: "bash fake.sh", APP_IMAGE: "x:1" } });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rotate-"));
    fs.mkdirSync(at("mysql", "secrets", "init"), { recursive: true });
    fs.copyFileSync(path.join(root, "deploy", "mysql", "rotate-password.sh"), at("mysql", "rotate-password.sh"));
    fs.writeFileSync(at("fake.sh"), 'echo "$*" >>calls\ncase "$*" in exec*) cat >>sql ;; esac\n');
    for (const f of ["mysql/secrets/users.env", "mysql/secrets/app.env", "staging.env"]) fs.writeFileSync(at(f), `PP_DB_IDENTITY_PASSWORD=${OLD}\nPP_DB_ISSUES_PASSWORD=${OLD}\n`);
    const stores = ["IDENTITY", "ISSUES", "SURVEY", "AUDIT"];
    fs.writeFileSync(at("mysql/secrets/jobs.env"), `PP_SETUP_PASSWORD=${OLD}\n` + stores.map((s) => `PP_MIGRATE_${s}_PASSWORD=${OLD}\n`).join(""));
    fs.writeFileSync(at("mysql/secrets/cutover.env"), stores.map((s) => `PP_DB_${s}_PASSWORD=${OLD}\n`).join(""));
    fs.writeFileSync(at("mysql/secrets/init/init.sql"), `CREATE DATABASE pp_identity;\nCREATE USER 'pp_migrate'@'%' IDENTIFIED BY '${OLD}' REQUIRE SSL;\n`);
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("keeps the old password until finish, writes the new one only for that user, and never prints it", () => {
    const r = run("begin", "identity");
    expect(r.status, r.stderr).toBe(0);
    const next = value("mysql/secrets/users.env", "PP_DB_IDENTITY_PASSWORD")!;
    expect(next).toMatch(/^[0-9a-f]{48}$/);
    expect(next).not.toBe(OLD);
    expect([value("mysql/secrets/app.env", "PP_DB_IDENTITY_PASSWORD"), value("staging.env", "PP_DB_IDENTITY_PASSWORD")]).toEqual([next, next]);
    expect(value("staging.env", "PP_DB_ISSUES_PASSWORD")).toBe(OLD);
    expect(read("sql")).toContain("RETAIN CURRENT PASSWORD");
    expect(r.stdout + r.stderr + read("calls")).not.toContain(next);
    expect(run("begin", "identity").status).not.toBe(0);
    expect(run("finish", "identity").status).toBe(0);
    expect(read("sql")).toContain("DISCARD OLD PASSWORD");
    expect(run("finish", "identity").status).not.toBe(0);
  });

  it("changes no password when a place to write the new one is missing, read from a file or cannot be written", () => {
    const refused = (who: string, message: RegExp) => {
      for (const step of ["begin", "leaked"]) {
        const r = run(step, who);
        expect(r.status, `${step} ${who}`).not.toBe(0);
        expect(r.stderr).toMatch(message);
      }
      expect(fs.existsSync(at("sql")), "no statement reached the database").toBe(false);
      expect(value("mysql/secrets/users.env", "PP_DB_IDENTITY_PASSWORD")).toBe(OLD);
      expect(fs.existsSync(at("mysql/secrets/rotating." + who))).toBe(false);
    };
    const withFile = (f: string, text: string | null, check: () => void) => {
      const was = read(f);
      if (text === null) fs.rmSync(at(f)); else fs.writeFileSync(at(f), text);
      check();
      fs.writeFileSync(at(f), was);
    };
    const other = `PP_DB_ISSUES_PASSWORD=${OLD}\n`;
    withFile("staging.env", `${read("staging.env")}PP_DB_IDENTITY_PASSWORD_FILE=/run/secrets/identity\n`, () => refused("identity", /PP_DB_IDENTITY_PASSWORD_FILE is set/));
    withFile("mysql/secrets/app.env", other, () => refused("identity", /app\.env has no PP_DB_IDENTITY_PASSWORD= line/));
    withFile("staging.env", `PP_IDENTITY_STORE=data\n${other}`, () => refused("identity", /staging\.env has no PP_DB_IDENTITY_PASSWORD= line/));
    withFile("mysql/secrets/app.env", null, () => refused("identity", /app\.env is missing or cannot be written/));
    withFile("mysql/secrets/init/init.sql", null, () => refused("migrate", /init\.sql is missing/));
    fs.chmodSync(at("mysql/secrets/app.env"), 0o444);
    if (process.getuid?.() !== 0) refused("identity", /app\.env is missing or cannot be written/);
    fs.chmodSync(at("mysql/secrets/app.env"), 0o644);
    // a store that is not switched needs no line in staging.env
    fs.writeFileSync(at("staging.env"), other);
    expect(run("begin", "identity").status).toBe(0);
  });

  it("rotates a password kept in the app volume's file: the file gets it on standard input and the app is restarted", () => {
    // the stand-in keeps what is piped into the container that writes the file
    fs.writeFileSync(at("fake.sh"), 'echo "$*" >>calls\ncase "$*" in exec*) cat >>sql ;; *"mv -f"*) cat >written ;; esac\n');
    const line = "PP_DB_IDENTITY_PASSWORD_FILE=/var/lib/pulse/db-secrets/PP_DB_IDENTITY_PASSWORD";
    fs.writeFileSync(at("staging.env"), `PP_IDENTITY_STORE=data\n${line}\n`);
    const r = run("begin", "identity");
    expect(r.status, r.stderr).toBe(0);
    const next = value("mysql/secrets/users.env", "PP_DB_IDENTITY_PASSWORD")!;
    expect(next).not.toBe(OLD);
    expect(read("written")).toBe(next);
    expect(read("staging.env")).toBe(`PP_IDENTITY_STORE=data\n${line}\n`);
    expect(read("calls")).toMatch(/^restart app$/m);
    expect(r.stdout + r.stderr + read("calls")).not.toContain(next);
  });

  it("does not discard the old password while the volume file does not hold the new one", () => {
    // the stand-in's volume file is "written"; "fail-write" makes writing it fail, and the comparison is done as the real one does it
    fs.writeFileSync(at("fake.sh"), 'echo "$*" >>calls\ncase "$*" in exec*) cat >>sql ;; *"mv -f"*) [ ! -e fail-write ] || exit 1; cat >written ;; *\'$(cat)\'*) [ "$(cat)" = "$(cat written)" ] ;; esac\n');
    fs.writeFileSync(at("staging.env"), "PP_IDENTITY_STORE=data\nPP_DB_IDENTITY_PASSWORD_FILE=/var/lib/pulse/db-secrets/PP_DB_IDENTITY_PASSWORD\n");
    fs.writeFileSync(at("written"), OLD);
    fs.writeFileSync(at("fail-write"), "");
    expect(run("begin", "identity").status).not.toBe(0);
    const refused = run("finish", "identity");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/NOT discarded.*leaked identity.*SECRET_FILES=1/);
    expect(read("sql")).not.toContain("DISCARD");
    expect(fs.existsSync(at("mysql/secrets/rotating.identity"))).toBe(true);
    // what "SECRET_FILES=1 switch.sh" does: the file gets the password of the host files
    const next = value("mysql/secrets/app.env", "PP_DB_IDENTITY_PASSWORD")!;
    fs.writeFileSync(at("written"), next);
    const done = run("finish", "identity");
    expect(done.status, done.stderr).toBe(0);
    expect(read("sql")).toContain("DISCARD OLD PASSWORD");
    expect(done.stdout + done.stderr + refused.stderr + read("calls")).not.toContain(next);
  });

  it("gives a rotated migration password to the jobs and to the first-start SQL of a rebuilt server", () => {
    const r = run("begin", "migrate");
    expect(r.status, r.stderr).toBe(0);
    const next = value("mysql/secrets/jobs.env", "PP_MIGRATE_IDENTITY_PASSWORD")!;
    expect(next).not.toBe(OLD);
    expect(value("mysql/secrets/cutover.env", "PP_DB_IDENTITY_PASSWORD")).toBe(next);
    expect(read("mysql/secrets/init/init.sql")).toContain(`IDENTIFIED BY '${next}' REQUIRE SSL`);
    expect(read("mysql/secrets/init/init.sql")).toContain("CREATE DATABASE pp_identity;");
    expect(value("mysql/secrets/jobs.env", "PP_SETUP_PASSWORD")).toBe(OLD);
    expect(value("staging.env", "PP_DB_IDENTITY_PASSWORD")).toBe(OLD);
  });
});
