/**
 * Where the files that exist today live (S-259, docs/backend/MEDIA_STORAGE.md section 9). Read-only: these functions list rows and open files;
 * nothing here writes to an existing table or deletes an existing file.
 *
 *   issue_media          issues store, AES-GCM files in CIVIC_MEDIA_DIR, no hash recorded (the decrypt check and the recorded size stand in)
 *   photo_submission     identity store, plain files in PHOTO_SUBMISSIONS_DIR with a recorded sha256; only APPROVED ones are public material
 *   consultation_audio   survey store, plain files in CONSULT_AUDIO_DIR with a recorded sha256
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { issuesDb, identityDb, surveyDb } from "../civic/core/asyncBridge";
import { audioDir } from "../civic/consultations/staff";
import { mediaDir } from "../civic/issues/media";
import "../photo-submissions"; // registers the photo_submissions table migration, so a stand-alone run (the migration script) can read it
import type { Purpose } from "./purposes";

export const SOURCE_NAMES = ["issue_media", "photo_submission", "consultation_audio"] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];

export interface SourceItem {
  source: SourceName;
  /** The id in the source table. */
  ref: string;
  /** The id the object gets: the same id for issue media (its owner pseudonym is keyed on it), a hash of the source id otherwise. */
  mediaId: string;
  purpose: Purpose;
  mime: string;
  ownerId: string;
  ownerItem: string | null;
  createdAt: string;
  retentionUntil: string | null;
  /** True when the file is an AES-GCM file written by the issue media code. */
  sealed: boolean;
  expectBytes: number | null;
  expectSha: string | null;
  /** Why this row is not migrated at all (a reason code), or null. */
  skip: string | null;
  /** The file's bytes as stored, or null when the file is missing. */
  read(): Promise<Buffer | null>;
  /** Delete the local file. Only the finalize step (finalize.ts) calls this. */
  remove(): Promise<void>;
}

/** Where the migrated objects of a source start in `source_ref`. */
export const sourceRef = (source: SourceName, ref: string): string => `${source}:${ref}`;
const derivedId = (source: SourceName, ref: string): string => crypto.createHash("sha256").update(`${source}:${ref}`).digest("hex").slice(0, 32);

const photosDir = (): string => path.resolve(process.env.PHOTO_SUBMISSIONS_DIR || path.join("data", "photo-submissions"));

const inside = (root: string, rel: string): string | null => {
  const p = path.resolve(root, rel);
  return p === root || p.startsWith(root + path.sep) ? p : null;
};
const reader = (file: string | null) => async (): Promise<Buffer | null> => {
  if (!file) return null;
  try { return await fs.readFile(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
};

const remover = (file: string | null) => async (): Promise<void> => { if (file) await fs.rm(file, { force: true }); };
const local = (file: string | null) => ({ read: reader(file), remove: remover(file) });

export interface SourceReader { name: SourceName; list(offset: number, limit: number): Promise<SourceItem[]> }

const issueMedia: SourceReader = {
  name: "issue_media",
  async list(offset, limit) {
    const rows = await (await issuesDb()).all<{ id: string; owner_id: string; kind: string; mime: string; bytes: number; file: string; issue_id: string | null; created_at: string; retain_until: string }>(
      `SELECT id, owner_id, kind, mime, bytes, file, issue_id, created_at, retain_until FROM issue_media ORDER BY created_at, id LIMIT ${Math.floor(limit)} OFFSET ${Math.floor(offset)}`);
    return rows.map((r): SourceItem => ({
      source: "issue_media", ref: r.id, mediaId: r.id, purpose: "issue_photo", mime: r.mime, ownerId: r.owner_id,
      // A profile photo carries a keyed marker in issue_id, which names no report and is not copied.
      ownerItem: r.issue_id && !r.issue_id.startsWith("profile:") && r.issue_id.length <= 64 ? r.issue_id : null,
      createdAt: r.created_at, retentionUntil: r.retain_until, sealed: true, expectBytes: Number(r.bytes), expectSha: null,
      // An upload not tied to a report is purged by the existing job within a day; a copy would outlive its retention rule.
      skip: !/^[0-9a-f]{32}$/.test(r.id) ? "bad_id" : r.kind !== "photo" ? "voice_note_has_no_purpose" : !r.issue_id ? "unattached_upload" : null,
      ...local(inside(path.resolve(mediaDir()), path.basename(r.file))),
    }));
  },
};

const photoSubmissions: SourceReader = {
  name: "photo_submission",
  async list(offset, limit) {
    const rows = await (await identityDb()).all<{ id: string; created_at: string; file: string; mime: string; bytes: number; sha256: string; status: string }>(
      `SELECT id, created_at, file, mime, bytes, sha256, status FROM photo_submissions ORDER BY created_at, id LIMIT ${Math.floor(limit)} OFFSET ${Math.floor(offset)}`);
    return rows.map((r): SourceItem => ({
      source: "photo_submission", ref: r.id, mediaId: derivedId("photo_submission", r.id), purpose: "public_photo", mime: r.mime, ownerId: "system:migration",
      ownerItem: /^[A-Za-z0-9_-]{1,64}$/.test(r.id) ? r.id : null, createdAt: r.created_at, retentionUntil: null, sealed: false, expectBytes: Number(r.bytes), expectSha: r.sha256,
      // Public material is only what a reviewer approved. Pending and rejected photos stay where they are: this tool has no private home for them.
      skip: r.status !== "approved" ? "not_approved" : null,
      ...local(inside(photosDir(), path.basename(r.file))),
    }));
  },
};

const consultationAudio: SourceReader = {
  name: "consultation_audio",
  async list(offset, limit) {
    const rows = await (await surveyDb()).all<{ id: string; uploader_pseudonym: string; mime: string; bytes: number; sha256: string; path: string; uploaded_at: string }>(
      `SELECT id, uploader_pseudonym, mime, bytes, sha256, path, uploaded_at FROM consultation_audio_files ORDER BY uploaded_at, id LIMIT ${Math.floor(limit)} OFFSET ${Math.floor(offset)}`);
    return rows.map((r): SourceItem => ({
      source: "consultation_audio", ref: r.id, mediaId: derivedId("consultation_audio", r.id), purpose: "consultation_audio", mime: r.mime, ownerId: r.uploader_pseudonym,
      ownerItem: r.id.length <= 64 ? r.id : null, createdAt: r.uploaded_at, retentionUntil: null, sealed: false, expectBytes: Number(r.bytes), expectSha: r.sha256, skip: null,
      ...local(inside(path.resolve(audioDir()), r.path)),
    }));
  },
};

/**
 * Write a submitted photo's local file back if it is gone (finalize removed it). Used before the copy of a photo that is no longer approved is
 * removed (owners.ts): the submission still exists, so its picture must not be lost with the public copy.
 */
export async function restorePhotoFile(ref: string, data: Buffer): Promise<void> {
  const row = await (await identityDb()).get<{ file: string }>("SELECT file FROM photo_submissions WHERE id = ?", [ref]);
  const file = row ? inside(photosDir(), path.basename(row.file)) : null;
  if (!file) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.writeFile(file, data, { mode: 0o600, flag: "wx" }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
}

export const SOURCES: Record<SourceName, SourceReader> = { issue_media: issueMedia, photo_submission: photoSubmissions, consultation_audio: consultationAudio };
