import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getStore, migrate, resetDbForTests } from "../../server/civic/core";
import { createBackup, restoreDrill, restoreToLive, rotateBackups } from "../../server/civic/backup";
import { FILES_POOL, targetPath } from "../../server/civic/backupFiles";
import "../../server/civic/issues/media";

/** S-273: the photos and recordings the rows point to are part of the restore check. All data here is SYNTHETIC. */
const KEY = crypto.randomBytes(32);
const envSave = { ...process.env };
let dir: string, bdir: string, media: string, photo: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-files-"));
  bdir = path.join(dir, "backups");
  media = path.join(dir, "media");
  Object.assign(process.env, { CIVIC_DB: path.join(dir, "civic.db"), CIVIC_MEDIA_DIR: media, PHOTO_SUBMISSIONS_DIR: path.join(dir, "photos") });
  delete process.env.CONSULT_AUDIO_DIR;
  resetDbForTests();
  migrate();
  photo = path.join(media, "abc.bin");
  fs.mkdirSync(path.join(media, "consultation-audio", "c1"), { recursive: true });
  fs.writeFileSync(photo, "SYNTHETIC photo");
  fs.writeFileSync(path.join(media, "consultation-audio", "c1", "one.mp3"), "SYNTHETIC audio");
  getStore("issues").prepare("INSERT INTO issue_media (id, owner_id, kind, mime, bytes, file, issue_id, created_at, retain_until) VALUES ('m1','p','photo','image/jpeg',15,'abc.bin','i1','2026-01-01','2099-01-01')").run();
});
afterEach(() => {
  resetDbForTests();
  process.env = { ...envSave };
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("civic backup with files @E2E-710", () => {
  it("leaves files out unless asked, and the drill says how many rows name one", () => {
    const b = createBackup({ dir: bdir, key: KEY });
    expect(b.manifest.files).toBeUndefined();
    const d = restoreDrill({ file: b.manifestFile, key: KEY });
    expect(d.ok).toBe(true);
    expect(d.notes.join(" ")).toContain("1 database row(s) name a photo or recording");
  });

  it("holds each file once, encrypted, and reuses it in the next set", () => {
    const a = createBackup({ dir: bdir, key: KEY, files: true, now: new Date("2026-01-01T00:00:00Z") });
    expect(a.manifest.files!.entries.map((e) => `${e.root}/${e.path}`).sort()).toEqual(["civic-media/abc.bin", "consultation-audio/c1/one.mp3"]);
    const pool = fs.readdirSync(path.join(bdir, FILES_POOL));
    for (const f of pool) expect(fs.readFileSync(path.join(bdir, FILES_POOL, f)).toString()).not.toContain("SYNTHETIC");
    createBackup({ dir: bdir, key: KEY, files: true, now: new Date("2026-01-02T00:00:00Z") });
    expect(fs.readdirSync(path.join(bdir, FILES_POOL)).sort()).toEqual(pool.sort());
  });

  it("fails the drill when a named file was not there, or a copy is damaged", () => {
    fs.rmSync(photo);
    const missing = createBackup({ dir: bdir, key: KEY, files: true });
    expect(restoreDrill({ file: missing.manifestFile, key: KEY }).problems.join(" ")).toContain("issue_media: the file civic-media/abc.bin is not in the backup");
    fs.rmSync(bdir, { recursive: true });
    fs.writeFileSync(photo, "SYNTHETIC photo");
    const b = createBackup({ dir: bdir, key: KEY, files: true });
    const entry = b.manifest.files!.entries.find((e) => e.path === "abc.bin")!;
    fs.appendFileSync(path.join(bdir, FILES_POOL, entry.pool), "x");
    expect(restoreDrill({ file: b.manifestFile, key: KEY }).problems.join(" ")).toContain("does not match its checksum");
  });

  it("drops a file from the pool once no kept set names it (an erasure ages out with rotation)", () => {
    createBackup({ dir: bdir, key: KEY, files: true, now: new Date("2026-01-01T00:00:00Z") });
    fs.rmSync(photo);
    createBackup({ dir: bdir, key: KEY, files: true, now: new Date("2026-01-02T00:00:00Z") });
    expect(fs.readdirSync(path.join(bdir, FILES_POOL))).toHaveLength(2);
    rotateBackups(bdir, 1);
    expect(fs.readdirSync(path.join(bdir, FILES_POOL))).toHaveLength(1);
  });

  it("restores stores and files to a new machine, and refuses to write over data", () => {
    const b = createBackup({ dir: bdir, key: KEY, files: true });
    expect(() => restoreToLive({ file: b.manifestFile, key: KEY })).toThrow(/already exists/);
    resetDbForTests();
    const fresh = path.join(dir, "fresh");
    fs.mkdirSync(fresh);
    Object.assign(process.env, { CIVIC_DB: path.join(fresh, "civic.db"), CIVIC_MEDIA_DIR: path.join(fresh, "media"), PHOTO_SUBMISSIONS_DIR: path.join(fresh, "photos") });
    const r = restoreToLive({ file: b.manifestFile, key: KEY });
    expect(r.files).toBe(2);
    expect(fs.readFileSync(path.join(fresh, "media", "consultation-audio", "c1", "one.mp3"), "utf8")).toBe("SYNTHETIC audio");
    const db = new DatabaseSync(r.stores.issues, { readOnly: true });
    expect(db.prepare("SELECT file FROM issue_media").get()).toMatchObject({ file: "abc.bin" });
    db.close();
  });

  it("refuses a manifest path that would leave its folder", () => {
    const e = { root: "civic-media" as const, path: "../../etc/x", pool: "", plainBytes: 0, sha256: "", encBytes: 0, encSha256: "" };
    expect(() => targetPath(e, { "civic-media": media, "consultation-audio": media, "photo-submissions": media })).toThrow(/unsafe/);
  });
});
