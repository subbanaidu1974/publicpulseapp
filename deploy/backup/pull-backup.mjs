#!/usr/bin/env node
/**
 * Pulls the newest backup set from the server to this computer and checks every checksum (S-273, docs/BACKUP_SQLITE.md). Node only, no packages,
 * no key: it never decrypts. Nothing on the server is changed, and no set on this computer is deleted.
 *
 *   node pull-backup.mjs pull  --from user@host:/path/to/sets --to <folder> [--key <ssh private key>]
 *   node pull-backup.mjs check --to <folder>        exit 1 when the last pull failed or the newest good set is older than the limit
 *
 *   --max-age-hours 36      a newer set than this must exist, on the server (pull) and here (check)
 *   --alert-file <path>     written on a failure and removed on success: point it at a file you will see, e.g. on the desktop
 *   --alert-cmd <program>   a program of your own, run with one argument saying what failed
 * The same settings as environment variables: PULL_FROM, PULL_TO, PULL_KEY, PULL_MAX_AGE_HOURS, PULL_ALERT_FILE, PULL_ALERT_CMD.
 * --from may also be a local folder (a rehearsal, or a mounted drive). ssh and scp are the ones on PATH (PULL_SSH, PULL_SCP to override).
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name, env) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : process.env[env]; };
const to = opt("to", "PULL_TO");
const from = opt("from", "PULL_FROM");
const key = opt("key", "PULL_KEY");
const alertFile = opt("alert-file", "PULL_ALERT_FILE");
const alertCmd = opt("alert-cmd", "PULL_ALERT_CMD");
const maxHours = Number(opt("max-age-hours", "PULL_MAX_AGE_HOURS") || 36);

const CIVIC = /^civic-(\d{8}T\d{6}Z)\.manifest\.json$/;
const MEDIA = /^media-(\d{8}T\d{6}Z)\.manifest\.json$/;
const HASHED = /^[0-9a-f]{64}\.enc$/;
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const need = (ok, what) => { if (!ok) throw new Error(what); };
const newest = (names, re) => names.filter((n) => re.test(n)).sort().pop();
const hoursOld = (stamp) => (Date.now() - Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"))) / 3_600_000;

function run(program, args) {
  const script = program.endsWith(".mjs");
  const r = spawnSync(script ? process.execPath : program, script ? [program, ...args] : args, { encoding: "utf8", timeout: 30 * 60_000 });
  need(!r.error && r.status === 0, `${path.basename(program)} failed: ${(r.error?.message || r.stderr || "exit " + r.status).trim().split("\n").pop()}`);
  return r.stdout;
}

/** The server folder: list(sub) and get(relative path, local file). */
function source(spec) {
  const remote = /^([A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]{2,}):(\/[A-Za-z0-9_./-]*)$/.exec(spec);
  if (!remote) {
    need(fs.existsSync(spec), `the folder ${spec} does not exist`);
    return {
      list: (sub) => { try { return fs.readdirSync(path.join(spec, sub)); } catch { return []; } },
      get: (rel, file) => fs.copyFileSync(path.join(spec, rel), file),
    };
  }
  const [, host, dir] = remote;
  const auth = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", ...(key ? ["-i", key] : [])];
  const root = dir.replace(/\/$/, "");
  return {
    list: (sub) => run(process.env.PULL_SSH || "ssh", [...auth, host, `ls -1 -- '${root}/${sub}' 2>/dev/null || test ! -e '${root}/${sub}'`]).split(/\r?\n/).filter(Boolean),
    get: (rel, file) => { run(process.env.PULL_SCP || "scp", [...auth, "-q", `${host}:${root}/${rel}`, file]); },
  };
}

/** Copy one file unless the copy already here has the right checksum. A copy that fails its check never takes the real name. */
function fetch(src, rel, dest, want) {
  if (fs.existsSync(dest) && sha(dest) === want.sha256) return 0;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.partial`;
  fs.rmSync(part, { force: true });
  src.get(rel, part);
  const size = fs.statSync(part).size, sum = sha(part);
  if (size !== want.bytes || sum !== want.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`${rel}: ${size !== want.bytes ? `${size} bytes, the manifest says ${want.bytes}` : "checksum differs from the manifest"}`);
  }
  fs.renameSync(part, dest);
  return 1;
}

/** Every file a manifest names, as [relative path, {bytes, sha256}]. Names come from another machine, so each is checked before it is used. */
function named(manifest) {
  const file = (name, re) => { need(typeof name === "string" && re.test(name), "the manifest names a file this script will not write"); return name; };
  if (manifest.version === 2 && manifest.stores) {
    return [
      ...Object.values(manifest.stores).map((s) => [file(s.file, /^civic-\d{8}T\d{6}Z\.[a-z]+\.db\.enc$/), { bytes: s.bytes, sha256: s.sha256 }]),
      ...(manifest.files?.entries ?? []).map((e) => [`files-pool/${file(e.pool, HASHED)}`, { bytes: e.encBytes, sha256: e.encSha256 }]),
    ];
  }
  need(manifest.kind === "media-content" && manifest.version === 1, "a manifest of a kind this script does not know");
  const db = manifest.database;
  need(db.engine === "sqlite", "the media set's database is a MySQL dump, which this script does not pull");
  return [
    [file(db.file, /^media-\d{8}T\d{6}Z\.db\.enc$/), { bytes: db.bytes, sha256: db.sha256 }],
    ...manifest.objects.map((o) => [`media-objects/${file(o.pool, HASHED)}`, { bytes: o.encBytes, sha256: o.encSha256 }]),
  ];
}

function pullSet(src, sub, name, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${name}.partial`);
  fs.rmSync(tmp, { force: true });
  src.get(sub + name, tmp);
  const list = named(JSON.parse(fs.readFileSync(tmp, "utf8")));
  let copied = 0;
  for (const [rel, want] of list) copied += fetch(src, sub + rel, path.join(dir, rel), want);
  fs.renameSync(tmp, path.join(dir, name)); // last: a manifest here means its whole set is here and checked
  return { files: list.length, copied };
}

function pull() {
  need(from, "--from is not set");
  const src = source(from);
  const names = src.list("");
  const civic = newest(names, CIVIC);
  need(civic, "the server folder holds no backup set");
  const r = pullSet(src, "", civic, to);
  console.log(`pull: ${civic}: ${r.files} file(s) checked, ${r.copied} copied`);
  if (names.includes("media")) {
    const media = newest(src.list("media"), MEDIA);
    if (media) {
      const m = pullSet(src, "media/", media, path.join(to, "media"));
      console.log(`pull: ${media}: ${m.files} file(s) checked, ${m.copied} copied`);
    }
  }
  const age = hoursOld(CIVIC.exec(civic)[1]);
  need(age <= maxHours, `the newest set on the server is ${Math.floor(age)} hours old (limit ${maxHours}): the server has stopped making backups`);
  fs.writeFileSync(path.join(to, "LAST_SUCCESS"), `${new Date().toISOString()} ${civic}\n`);
}

function check() {
  need(!fs.existsSync(path.join(to, "FAILED")), "the last pull did not succeed: " + (fs.existsSync(path.join(to, "FAILED")) ? fs.readFileSync(path.join(to, "FAILED"), "utf8").trim() : ""));
  const civic = fs.existsSync(to) ? newest(fs.readdirSync(to), CIVIC) : undefined;
  need(civic, "there is no backup set on this computer");
  const age = hoursOld(CIVIC.exec(civic)[1]);
  need(age <= maxHours, `the newest set here is ${Math.floor(age)} hours old (limit ${maxHours})`);
  for (const [rel, want] of named(JSON.parse(fs.readFileSync(path.join(to, civic), "utf8")))) {
    need(fs.existsSync(path.join(to, rel)) && sha(path.join(to, rel)) === want.sha256, `${rel} is missing or damaged on this computer`);
  }
  console.log(`check: ok, ${civic} is ${Math.floor(age)} hours old and every file matches`);
}

if (!["pull", "check"].includes(command) || !to || !(maxHours > 0)) {
  console.error("usage: pull-backup.mjs pull|check --to <folder> [--from user@host:/path | folder] (see the head of this file)");
  process.exit(2);
}
try {
  if (command === "pull") {
    pull();
    fs.rmSync(path.join(to, "FAILED"), { force: true });
  } else check();
  if (alertFile) fs.rmSync(alertFile, { force: true });
} catch (e) {
  const line = `People Pulse backup ${command} FAILED: ${e.message}`;
  console.error(line);
  const note = (file) => { try { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, `${new Date().toISOString()} ${line}\n`); } catch (x) { console.error(`could not write ${file}: ${x.message}`); } };
  if (command === "pull") note(path.join(to, "FAILED"));
  if (alertFile) note(alertFile);
  if (alertCmd) { try { run(alertCmd, [line]); } catch (x) { console.error(`the alert program failed, nobody was told: ${x.message}`); } }
  process.exit(1);
}
