import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** S-273: the pull to the owner's computer and the server's cron script, against stand-ins (no server, no ssh, SYNTHETIC bytes). */
const root = path.resolve(import.meta.dirname, "..", "..");
const script = path.join(root, "deploy", "backup", "pull-backup.mjs");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";
const sha = (b: string) => crypto.createHash("sha256").update(b).digest("hex");
let dir = "";
const at = (...p: string[]) => path.join(dir, ...p);
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-pull-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function makeSet(folder: string, when = new Date()) {
  fs.mkdirSync(path.join(folder, "files-pool"), { recursive: true });
  const s = stamp(when), entry = (name: string, body: string) => { fs.writeFileSync(path.join(folder, name), body); return { bytes: body.length, sha256: sha(body) }; };
  const store = `civic-${s}.identity.db.enc`, pool = `${"a".repeat(64)}.enc`;
  const held = entry(`files-pool/${pool}`, "SYNTHETIC file");
  const manifest = { version: 2, createdAt: when.toISOString(), stores: { identity: { file: store, ...entry(store, "SYNTHETIC store") } }, files: { entries: [{ pool, encBytes: held.bytes, encSha256: held.sha256 }] } };
  fs.writeFileSync(path.join(folder, `civic-${s}.manifest.json`), JSON.stringify(manifest));
  return { manifest: `civic-${s}.manifest.json`, store, pool };
}
const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
const pull = (from: string, extra: string[] = []) => run(["pull", "--from", from, "--to", at("here"), ...extra]);

describe("pull-backup.mjs @E2E-711", { timeout: 120_000 }, () => {
  it("copies the newest set, checks it, and copies nothing twice", () => {
    makeSet(at("server"), new Date(Date.now() - 3_600_000));
    const s = makeSet(at("server"));
    const r = pull(at("server"));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("2 file(s) checked");
    expect(fs.readdirSync(at("here")).filter((f) => f.endsWith(".manifest.json"))).toEqual([s.manifest]);
    expect(pull(at("server")).stdout).toContain("0 copied");
    expect(run(["check", "--to", at("here")]).status).toBe(0);
  });

  it("keeps no manifest for a damaged set, raises the alert file, and clears it after a good pull", () => {
    const s = makeSet(at("server"));
    fs.writeFileSync(at("server", s.store), "SYNTHETIC stOre");
    const flag = ["--alert-file", at("desk", "BACKUP-FAILED.txt")];
    const r = pull(at("server"), flag);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("checksum differs");
    expect(fs.existsSync(at("here", s.manifest))).toBe(false);
    expect(fs.existsSync(at("desk", "BACKUP-FAILED.txt"))).toBe(true);
    expect(run(["check", "--to", at("here")]).status).toBe(1);
    fs.writeFileSync(at("server", s.store), "SYNTHETIC store");
    expect(pull(at("server"), flag).status).toBe(0);
    expect(fs.existsSync(at("desk", "BACKUP-FAILED.txt"))).toBe(false);
    expect(fs.existsSync(at("here", "FAILED"))).toBe(false);
  });

  it("fails when the server stopped making sets, and when a copy here is later damaged", () => {
    const s = makeSet(at("server"), new Date(Date.now() - 100 * 3_600_000));
    const r = pull(at("server"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stopped making backups");
    expect(run(["check", "--to", at("here"), "--max-age-hours", "200"]).status).toBe(1); // the failed pull is still recorded
    fs.rmSync(at("here", "FAILED"));
    expect(run(["check", "--to", at("here"), "--max-age-hours", "200"]).status).toBe(0);
    fs.appendFileSync(at("here", "files-pool", s.pool), "x");
    expect(run(["check", "--to", at("here"), "--max-age-hours", "200"]).stderr).toContain("missing or damaged");
  });

  it("refuses a manifest that names a file outside the folder", () => {
    const s = makeSet(at("server"));
    const m = JSON.parse(fs.readFileSync(at("server", s.manifest), "utf8"));
    m.stores.identity.file = "../outside.db.enc";
    fs.writeFileSync(at("server", s.manifest), JSON.stringify(m));
    expect(pull(at("server")).stderr).toContain("will not write");
  });

  it("uses ssh and scp for a server folder, with the key given and no prompt", () => {
    const s = makeSet(at("server"));
    // stand-ins: they record their arguments and serve the local folder
    fs.writeFileSync(at("ssh.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(at("calls"))}, process.argv.slice(2).join(" ") + "\\n");\nconsole.log(fs.readdirSync(${JSON.stringify(at("server"))}).join("\\n"));\n`);
    fs.writeFileSync(at("scp.mjs"), `import fs from "node:fs";\nconst [from, to] = process.argv.slice(-2);\nfs.appendFileSync(${JSON.stringify(at("calls"))}, process.argv.slice(2).join(" ") + "\\n");\nfs.copyFileSync(${JSON.stringify(at("server") + "/")} + from.split(":/srv/sets/")[1], to);\n`);
    const r = run(["pull", "--from", "backup@example.test:/srv/sets", "--to", at("here"), "--key", "my-key"], { PULL_SSH: at("ssh.mjs"), PULL_SCP: at("scp.mjs") });
    expect(r.status, r.stderr).toBe(0);
    const calls = fs.readFileSync(at("calls"), "utf8");
    expect(calls).toContain("BatchMode=yes");
    expect(calls).toContain("-i my-key");
    expect(calls).toContain(`backup@example.test:/srv/sets/${s.store}`);
  });

  it("also pulls the newest media set, objects included", () => {
    makeSet(at("server"));
    const media = at("server", "media");
    fs.mkdirSync(path.join(media, "media-objects"), { recursive: true });
    const pool = `${"b".repeat(64)}.enc`, db = `media-${stamp()}.db.enc`;
    fs.writeFileSync(path.join(media, db), "SYNTHETIC db");
    fs.writeFileSync(path.join(media, "media-objects", pool), "SYNTHETIC object");
    const manifest = { kind: "media-content", version: 1, database: { engine: "sqlite", file: db, bytes: 12, sha256: sha("SYNTHETIC db") }, objects: [{ pool, encBytes: 16, encSha256: sha("SYNTHETIC object") }] };
    fs.writeFileSync(path.join(media, `media-${stamp()}.manifest.json`), JSON.stringify(manifest));
    const r = pull(at("server"));
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(at("here", "media", "media-objects", pool), "utf8")).toBe("SYNTHETIC object");
  });

  it("holds no server address and no key path", () => {
    for (const f of ["pull-backup.mjs", "server-backup.sh", "crontab.example"]) {
      const text = fs.readFileSync(path.join(root, "deploy", "backup", f), "utf8");
      expect(text, f).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b|teluguvoter|id_rsa|id_ed25519/);
    }
  });
});

describe.skipIf(!bash)("server-backup.sh @E2E-712", { timeout: 120_000 }, () => {
  const env = () => ({ ...process.env, BACKUP_HOST_DIR: at("out").replace(/\\/g, "/"), DC: "bash fake-compose.sh" });
  const go = (extra: Record<string, string> = {}, ...args: string[]) => spawnSync(bash!, ["backup/server-backup.sh", ...args], { cwd: dir, encoding: "utf8", env: { ...env(), ...extra } });
  const compose = (body: string) => fs.writeFileSync(at("fake-compose.sh"), body);
  const good = 'if [ "$1" = cp ]; then mkdir -p "$3"; echo "{}" >"$3/civic-20260101T000000Z.manifest.json"; else echo "$@" >>calls; echo "backup: done"; fi\n';

  beforeEach(() => {
    fs.mkdirSync(at("backup"));
    fs.copyFileSync(path.join(root, "deploy", "backup", "server-backup.sh"), at("backup", "server-backup.sh"));
    compose(good);
  });

  it("mirrors the container's sets to the host and records it", () => {
    const r = go({ BACKUP_WITH_FILES: "1", BACKUP_MEDIA: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readdirSync(at("out", "sets"))).toEqual(["civic-20260101T000000Z.manifest.json"]);
    expect(fs.readFileSync(at("calls"), "utf8")).toContain("dist/scripts/backup.cjs --with-files");
    expect(fs.readFileSync(at("calls"), "utf8")).toContain("dist/scripts/media-backup.cjs backup");
    expect(go({}, "check").status).toBe(0);
  });

  it("records a failure, tells the alert hook, and keeps the last good sets", () => {
    expect(go().status).toBe(0);
    fs.writeFileSync(at("hook.sh"), `#!/usr/bin/env bash\necho "$1" >>"${at("told").replace(/\\/g, "/")}"\n`, { mode: 0o755 });
    compose('[ "$1" = cp ] || { echo "no such service" >&2; exit 1; }\n');
    const r = go({ BACKUP_ALERT_HOOK: at("hook.sh").replace(/\\/g, "/") });
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(at("out", "FAILED"), "utf8")).toContain("app container failed");
    expect(fs.readFileSync(at("told"), "utf8")).toContain("FAILED");
    expect(fs.readdirSync(at("out", "sets"))).toHaveLength(1);
    expect(go({}, "check").status).toBe(1);
  });

  it("does not call a set made with the public development key a success", () => {
    compose('echo "backup: CIVIC_BACKUP_KEY not set; using the public DEV key"\n');
    const r = go();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("public development key");
  });
});
