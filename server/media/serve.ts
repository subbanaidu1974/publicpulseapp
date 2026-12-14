/**
 * Reading a migrated file from the object store (S-259). The routes that serve issue photos, consultation recordings and submitted photos ask
 * here first and fall back to the local file. The routes keep their own access checks; this only chooses where the bytes come from.
 *
 *   stored     the copy exists, is `ready` and hashes to what was recorded: serve it
 *   withdrawn  the copy was taken down or erased, or the content database cannot say whether it was: serve nothing, not even the local file
 *   local      not copied, or the store cannot give the copy just now: the local file, as before
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { decryptMedia } from "../civic/issues/media";
import { contentDb, contentDbFile } from "./db";
import { RULES, type Purpose } from "./purposes";
import { MediaRepo, type MediaObjectRow } from "./repo";
import type { SourceName } from "./sources";
import { objectStore } from "./storeSelect";

export type StoredCopy = { state: "stored"; data: Buffer } | { state: "withdrawn" } | { state: "local" };
const LOCAL: StoredCopy = { state: "local" };
const WITHDRAWN: StoredCopy = { state: "withdrawn" };

/** Nothing is opened or created when there is no content database. */
const hasCopies = (): boolean => process.env.MEDIA_UPLOADS_ENABLED === "1" || !!process.env.MEDIA_DB_URL || (contentDbFile() !== ":memory:" && fs.existsSync(contentDbFile()));

export async function readStored(source: SourceName, ref: string): Promise<StoredCopy> {
  if (!hasCopies()) return LOCAL;
  let row: MediaObjectRow | undefined;
  try {
    row = await new MediaRepo(await contentDb()).bySource(`${source}:${ref}`);
  } catch (e) {
    console.error("[media] the content database could not be read:", (e as Error).message);
    return WITHDRAWN; // it may have been taken down or erased: nothing is served on a guess
  }
  if (!row) return LOCAL;
  if (row.state === "deleted") return WITHDRAWN;
  if (row.state !== "ready" || !row.object_key) return LOCAL;
  try {
    const stored = await objectStore().get(row.object_key);
    if (!stored) return LOCAL;
    let data = stored;
    if (RULES[row.purpose as Purpose].appEncrypt) {
      if (stored.subarray(0, 4).toString("latin1") !== "PPM1") return LOCAL;
      data = decryptMedia(stored, row.id);
    }
    return crypto.createHash("sha256").update(data).digest("hex") === row.sha256 ? { state: "stored", data } : LOCAL;
  } catch (e) {
    console.error("[media] a stored copy could not be read:", (e as Error).message);
    return LOCAL;
  }
}

/** The owning record is being removed on purpose: its copy is withdrawn now and the hourly purge takes the bytes. Throws, so the record is kept and tried again. */
export async function withdrawCopy(source: SourceName, ref: string, now: Date = new Date()): Promise<void> {
  if (!hasCopies()) return;
  const repo = new MediaRepo(await contentDb());
  const row = await repo.bySource(`${source}:${ref}`);
  if (row) await repo.softDelete(row.id, now.toISOString());
}

export async function storedOrLocal(source: SourceName, ref: string, local: () => Buffer | null): Promise<Buffer | null> {
  const copy = await readStored(source, ref);
  return copy.state === "stored" ? copy.data : copy.state === "withdrawn" ? null : local();
}
