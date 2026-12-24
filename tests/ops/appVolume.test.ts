import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * app-volume.sh load (S-273): the copy is handed to the container as a mounted file, never streamed into it (1.1 GB streamed that way stalled
 * Docker Desktop in the rebuild drill of 2026-12-24). Docker is replaced by a stand-in that records what it was asked to do.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";

const FAKE_DC = `#!/usr/bin/env bash
echo "$*" >> calls.log
wc -c | tr -d ' ' >> stdin.log
case "$*" in
  *find*) cat found.txt 2>/dev/null || true ;;
  *-xzf*)
    for a in "$@"; do case $a in *:/restore/app.tar.gz:ro) src=\${a%:/restore/app.tar.gz:ro} ;; esac; done
    gzip -dc "$src" | tar -tf - > mounted.txt ;;
esac
`;

function setUp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-appvol-"));
  fs.mkdirSync(path.join(dir, "mysql", "secrets"), { recursive: true });
  fs.mkdirSync(path.join(dir, "in", "data"), { recursive: true });
  fs.copyFileSync(path.join(root, "deploy/mysql/app-volume.sh"), path.join(dir, "mysql", "app-volume.sh"));
  fs.writeFileSync(path.join(dir, "mysql", "secrets", "backup.key"), crypto.randomBytes(32).toString("hex"));
  fs.writeFileSync(path.join(dir, "fake-dc.sh"), FAKE_DC);
  fs.writeFileSync(path.join(dir, "in", "data", "store.db"), crypto.randomBytes(4000));
  const made = spawnSync(bash!, ["-c", "tar -C in -czf - . | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:mysql/secrets/backup.key -out copy.tar.gz.enc"], { cwd: dir, encoding: "utf8" });
  expect(made.status, made.stderr).toBe(0);
  const load = () => spawnSync(bash!, ["mysql/app-volume.sh", "load", "copy.tar.gz.enc"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, DC: "bash fake-dc.sh", APP_IMAGE: "people-pulse:test", RESTORE_TMP: "" },
  });
  const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "");
  const leftovers = () => fs.readdirSync(dir).filter((n) => n.startsWith("pp-app-load."));
  return { dir, load, read, leftovers };
}

describe.skipIf(!bash)("app-volume.sh load", { timeout: 60_000 }, () => {
  it("mounts the unpacked copy into the container, streams nothing into it and leaves no unencrypted file behind", () => {
    const t = setUp();
    try {
      const r = t.load();
      expect(r.status, r.stderr).toBe(0);
      expect(t.read("calls.log")).toContain(":/restore/app.tar.gz:ro");
      expect(t.read("mounted.txt")).toContain("data/store.db");
      expect(t.read("stdin.log").split("\n").filter(Boolean).every((n) => n === "0")).toBe(true);
      expect(t.leftovers()).toEqual([]);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("refuses a volume that holds a database before unpacking, and a wrong key, leaving nothing behind", () => {
    const t = setUp();
    try {
      fs.writeFileSync(path.join(t.dir, "found.txt"), "/var/lib/pulse/identity.db\n");
      const full = t.load();
      expect(full.status).toBe(1);
      expect(full.stderr).toMatch(/load into an empty one/);
      fs.rmSync(path.join(t.dir, "found.txt"));
      fs.writeFileSync(path.join(t.dir, "mysql", "secrets", "backup.key"), "another-key");
      const wrong = t.load();
      expect(wrong.status).toBe(1);
      expect(t.read("calls.log")).not.toContain("-xzf");
      expect(t.leftovers()).toEqual([]);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });
});
