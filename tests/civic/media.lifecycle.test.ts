import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditDb, issuesDb, surveyDb } from "../../server/civic/core/asyncBridge";
import { audioRetentionDays, purgeClosedConsultationAudio, removeConsultationAudio } from "../../server/civic/consultations/staff";
import { defaultJobs } from "../../server/civic/jobs";
import { purgeExpiredMediaAsync, removeMediaOfDeletedIssues, removeMediaOfIssue, storeMedia } from "../../server/civic/issues/media";
import { IssueMedia } from "../../server/data/repos/issueMedia";
import { contentDb, setContentDb } from "../../server/media/db";
import { migrateMedia } from "../../server/media/migrate";
import { runMediaPurge } from "../../server/media/purge";
import { MediaRepo } from "../../server/media/repo";
import { objectStore, setObjectStore } from "../../server/media/service";
import { admin, callRaw, call, draft, endWorld, freshWorld, openConsultation, startServer, stopServer } from "./consultations/helpers";

/** Media goes with the record it belongs to, and consultation recordings have a retention setting (S-262). All files are made up here. */
let root = "";
const saved = { ...process.env };
const DAY = 86_400_000;

beforeAll(async () => { await startServer(); });
afterAll(async () => { await stopServer(); });
beforeEach(async () => {
  await freshWorld();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-life-"));
  for (const [k, d] of [["CIVIC_MEDIA_DIR", "issues"], ["CONSULT_AUDIO_DIR", "audio"], ["MEDIA_STORE_DIR", "store"]]) { process.env[k] = path.join(root, d); fs.mkdirSync(process.env[k]!, { recursive: true }); }
  process.env.MEDIA_UPLOADS_ENABLED = "1";
  delete process.env.CONSULT_AUDIO_RETENTION_DAYS;
  setObjectStore(null);
});
afterEach(async () => { endWorld(); (await contentDb()).close(); setContentDb(null); fs.rmSync(root, { recursive: true, force: true }); process.env = { ...saved }; });

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), Buffer.from("scan-life"), Buffer.from([0xff, 0xd9])]);
const ogg = () => { const b = Buffer.alloc(4000, 7); b.write("OggS", 0, "latin1"); return b; };
const files = (k: string): string[] => fs.readdirSync(process.env[k]!, { recursive: true }).map(String).filter((f) => !f.endsWith(".gitignore") && fs.statSync(path.join(process.env[k]!, f)).isFile());
const copies = async (prefix: string) => new MediaRepo(await contentDb()).migrated(prefix + ":");
const stored = async () => (await objectStore().list("private")).length;

async function attached(issueId: string): Promise<string> {
  const m = await storeMedia("owner-1", jpeg, "image/jpeg");
  await new IssueMedia(issuesDb()).attach(m.id, issueId);
  return m.id;
}
/** An issue row with just what the table needs. */
async function issueRow(id: string): Promise<void> {
  const db = issuesDb();
  const sql = db.engine === "sqlite" ? "SELECT name, type, (\"notnull\" = 1 AND dflt_value IS NULL) AS needed FROM pragma_table_info('issue')"
    : "SELECT column_name AS name, data_type AS type, (is_nullable = 'NO' AND column_default IS NULL) AS needed FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'issue'";
  const need = (await db.all<{ name: string; type: string; needed: number }>(sql)).filter((c) => c.name === "id" || Number(c.needed));
  await issuesDb().run(`INSERT INTO issue (${need.map((c) => c.name).join(",")}) VALUES (${need.map(() => "?").join(",")})`, need.map((c) => (c.name === "id" ? id : /INT|REAL/i.test(c.type) ? 0 : "x")));
}

describe("media goes with its issue (S-262) @E2E-338", () => {
  it("removes nothing by default: an issue table that was lost and has one new report costs no photo", async () => {
    const old = [await attached("ISSUE-old-1"), await attached("ISSUE-old-2")];
    await issueRow("ISSUE-new");
    expect(await purgeExpiredMediaAsync()).toBe(0);
    expect((await issuesDb().all("SELECT id FROM issue_media")).length).toBe(2);
    for (const id of old) expect(files("CIVIC_MEDIA_DIR").some((f) => f.includes(id))).toBe(true);
  });

  it("removeMediaOfIssue takes that issue's uploads and stored copies only", async () => {
    const gone = await attached("ISSUE-1"), kept = await attached("ISSUE-2"), marker = await attached("officer-application:a1");
    await migrateMedia({ apply: true, sources: ["issue_media"] });
    expect(await removeMediaOfIssue("officer-application:a1")).toBe(0);
    expect(await removeMediaOfIssue("ISSUE-1")).toBe(1);
    expect((await issuesDb().all<{ id: string }>("SELECT id FROM issue_media")).map((r) => r.id).sort()).toEqual([kept, marker].sort());
    expect(files("CIVIC_MEDIA_DIR").some((f) => f.includes(gone))).toBe(false);
    await runMediaPurge();
    expect(await stored()).toBe(2);
  });

  it("removes the file, the row and the stored copy once the issue row is gone, and leaves live issues and markers alone", async () => {
    process.env.PP_ISSUE_MEDIA_ORPHAN_PURGE = "1";
    await issueRow("ISSUE-kept");
    const kept = await attached("ISSUE-kept"), gone = await attached("ISSUE-gone"), marker = await attached("officer-application:a1");
    await migrateMedia({ apply: true, sources: ["issue_media"] });
    expect(await stored()).toBe(3);

    expect(await purgeExpiredMediaAsync()).toBe(1);
    const left = (await issuesDb().all<{ id: string }>("SELECT id FROM issue_media")).map((r) => r.id).sort();
    expect(left).toEqual([kept, marker].sort());
    expect(files("CIVIC_MEDIA_DIR").some((f) => f.includes(gone))).toBe(false);
    await runMediaPurge();
    expect(await stored()).toBe(2);
  });

  it("removes nothing when the issue table is empty or implausibly many uploads have lost their issue", async () => {
    process.env.PP_ISSUE_MEDIA_ORPHAN_PURGE = "1";
    await attached("ISSUE-gone");
    expect(await removeMediaOfDeletedIssues()).toBe(0); // no issues at all: more likely a wrong database
    await issueRow("ISSUE-other");
    for (let i = 0; i < 200; i++) await issuesDb().run("INSERT INTO issue_media (id,owner_id,kind,mime,bytes,file,issue_id,created_at,retain_until) VALUES (?,?,?,?,?,?,?,?,?)", [`${i}`.padStart(32, "0"), "o", "photo", "image/jpeg", 1, "none.jpg", "ISSUE-lost", "2026-12-01T00:00:00.000Z", "2027-12-01T00:00:00.000Z"]);
    expect(await removeMediaOfDeletedIssues()).toBe(0);
    process.env.PP_MEDIA_OWNER_PURGE_ALLOW = "issues";
    expect(await removeMediaOfDeletedIssues()).toBe(201);
  });
});

async function recording() {
  const d = draft();
  (d.clauses[0] as { audio?: unknown }).audio = [{ group: "farmers", file_id: "aud-001", duration_s: 42, status: "recorded" }];
  const { id, creator } = await openConsultation(d as never);
  expect((await callRaw(creator, "POST", `/${id}/audio/upload?clause=1&group=farmers`, ogg(), { "content-type": "audio/ogg" })).status).toBe(201);
  expect((await call(await admin(), "POST", `/${id}/audio/review`, { clause: 1, group: "farmers" })).status).toBe(200);
  return { id, play: `/${id}/clauses/1/audio/farmers` };
}
const closeAt = (id: string, at: Date) => surveyDb().run("UPDATE consultations SET status = 'closed', closed_at = ? WHERE id = ?", [at.toISOString(), id]);

describe("consultation recordings (S-262) @E2E-338", () => {
  it("are kept with no setting, or with one that is not a whole number of days", async () => {
    const { id } = await recording();
    await closeAt(id, new Date(Date.now() - 4000 * DAY));
    for (const v of ["", "0", "-1", "1.5", "often"]) {
      process.env.CONSULT_AUDIO_RETENTION_DAYS = v;
      expect(audioRetentionDays()).toBeNull();
      expect(await purgeClosedConsultationAudio()).toEqual({ consultations: 0, files: 0, failed: 0 });
    }
    expect(files("CONSULT_AUDIO_DIR")).toHaveLength(1);
  });

  it("are removed the set number of days after close, with the stored copy, and never while the consultation is open", async () => {
    const { id, play } = await recording();
    await migrateMedia({ apply: true, sources: ["consultation_audio"] });
    process.env.CONSULT_AUDIO_RETENTION_DAYS = "180";
    expect(await purgeClosedConsultationAudio(new Date(Date.now() + 4000 * DAY))).toMatchObject({ files: 0 }); // still open
    const closed = new Date();
    await closeAt(id, closed);
    expect(await purgeClosedConsultationAudio(new Date(closed.getTime() + 179 * DAY))).toMatchObject({ files: 0 });
    expect((await callRaw(null, "GET", play)).status).toBe(200);

    const job = defaultJobs().find((j) => j.name === "consultationAudioRetention")!;
    expect(await job.run(new Date(closed.getTime() + 180 * DAY))).toEqual({ consultations: 1, files: 1, failed: 0 });
    expect(files("CONSULT_AUDIO_DIR")).toEqual([]);
    expect((await callRaw(null, "GET", play)).status).toBe(404);
    await runMediaPurge();
    expect([await stored(), await copies("consultation_audio")]).toEqual([0, []]);
    expect(await auditDb().get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'consultation.audio.retention'")).toMatchObject({ n: 1 });
  });

  it("go with their consultation through removeConsultationAudio", async () => {
    const { id } = await recording();
    expect(await removeConsultationAudio(id)).toBe(1);
    expect(files("CONSULT_AUDIO_DIR")).toEqual([]);
    expect(await surveyDb().all("SELECT id FROM consultation_audio_files WHERE consultation_id = ?", [id])).toEqual([]);
  });
});
