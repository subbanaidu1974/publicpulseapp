import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { contentDb, setContentDb } from "../../server/media/db";
import { migrateMedia } from "../../server/media/migrate";
import { LocalObjectStore } from "../../server/media/objectStore";
import { formatRehearsal, runRehearsal, syntheticSource } from "../../server/media/rehearsal";
import { MediaRepo } from "../../server/media/repo";

/** The move to the object store (S-259) on SYNTHETIC files: an interrupted run resumes, counts and checksums agree, the rehearsal report is honest. */
let root = "";
const saved = { ...process.env };
beforeEach(() => { resetDbForTests(); migrate(); root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-resume-")); process.env.MEDIA_STORE_DIR = root; });
afterEach(async () => { (await contentDb()).close(); setContentDb(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const store = () => new LocalObjectStore(root, "k");
const base = async () => ({ store: store(), repo: new MediaRepo(await contentDb()), apply: true, sources: ["issue_media" as const], now: new Date("2026-12-01T10:00:00Z") });

describe("an interrupted move resumes and ends with the right counts (S-259) @E2E-540", () => {
  it("a run killed after the first page leaves a consistent half; the next run moves only the rest, and a third finds nothing to do", async () => {
    const o = await base();
    await expect(migrateMedia({ ...o, readers: { issue_media: syntheticSource({ count: 450, dieAtOffset: 200 }) } })).rejects.toThrow(/SYNTHETIC: the run was killed/);
    expect((await o.repo.migrated("issue_media:")).length).toBe(200);
    expect((await store().list("private")).length).toBe(200);

    const resume = await migrateMedia({ ...o, readers: { issue_media: syntheticSource({ count: 450 }) } });
    expect(resume.sources.issue_media).toMatchObject({ seen: 450, migrated: 250, alreadyDone: 200, failed: 0 });
    expect(resume.verified).toEqual({ checked: 450, mismatches: [] });
    expect((await o.repo.migrated("issue_media:")).length).toBe(450);
    expect((await store().list("private")).length).toBe(450);

    const again = await migrateMedia({ ...o, readers: { issue_media: syntheticSource({ count: 450 }) } });
    expect(again.sources.issue_media).toMatchObject({ migrated: 0, alreadyDone: 450, failed: 0 });
  });

  it("an object written but never recorded (a crash between the two steps) is replaced by the resume, not duplicated", async () => {
    const o = await base();
    const src = syntheticSource({ count: 3 });
    const first = (await src.list(0, 10))[0];
    await o.store.put(`private/${first.mediaId}`, Buffer.from("half written, never recorded"));
    const r = await migrateMedia({ ...o, readers: { issue_media: src } });
    expect(r.sources.issue_media).toMatchObject({ migrated: 3, failed: 0 });
    expect(r.verified).toEqual({ checked: 3, mismatches: [] });
    expect((await store().list("private")).length).toBe(3);
  });
});

describe("counts and checksums after the move (S-259) @E2E-541", () => {
  it("every copy reads back to the recorded checksum, and a copy damaged afterwards is named by the next run", async () => {
    const o = await base();
    const readers = { issue_media: syntheticSource({ count: 40 }) };
    const r = await migrateMedia({ ...o, readers });
    expect([r.sources.issue_media!.migrated, r.verified]).toEqual([40, { checked: 40, mismatches: [] }]);
    const rows = await o.repo.migrated("issue_media:");
    expect(rows.length).toBe(40);
    const bad = rows[7];
    const damaged = (await o.store.get(bad.object_key!))!; damaged[damaged.length - 1] ^= 0xff;
    await o.store.put(bad.object_key!, damaged);
    const next = await migrateMedia({ ...o, readers });
    expect(next.verified).toEqual({ checked: 40, mismatches: [bad.source_ref] });
  });
});

describe("the SYNTHETIC rehearsal report (S-259) @E2E-542", () => {
  it("moves invented files, kills and resumes, checks counts and checksums, rolls back, and says SYNTHETIC first", async () => {
    const o = await base();
    const r = await runRehearsal(o.store, o.repo, { count: 650 });
    expect(r).toMatchObject({ count: 650, rows: 650, objects: 650, checksumMismatches: 0 });
    expect(r.firstRun.killed).toBe(true);
    expect(r.rollback).toMatchObject({ removed: 650, failed: 0 });
    expect((await o.repo.migrated("issue_media:")).length).toBe(0);
    expect((await store().list("private")).length).toBe(0);
    const text = formatRehearsal(r, { store: "a local folder store", when: new Date("2026-12-15T10:00:00Z") });
    expect(text.split("\n")[0]).toBe("# SYNTHETIC media migration rehearsal");
    expect(text).toMatch(/^SYNTHETIC\. Invented files/m);
    expect(text).toContain("NOT a forecast of the production run");
    expect(text).toContain("Rows in the content database: 650 of 650");
  }, 90_000); // 650 files on disk: about 2 s alone, over 20 s seen in a full parallel run
});
