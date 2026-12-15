/**
 * Retention and purge for media objects (S-262, docs/backend/MEDIA_STORAGE.md section 7). One job (`mediaPurge`, hourly) does four things:
 *   1. retention: a ready object past its retention date is soft-deleted (unreadable at once);
 *   2. unattached: an upload that never became ready (waiting, stuck, rejected) is purged after the existing unattached window (24 hours);
 *   3. recovery window: a soft-deleted object is purged for good after its window. A citizen's private file has NO window (as the existing issue
 *      media: deleted means deleted); material an administrator publishes or takes down keeps MEDIA_RECOVERY_DAYS (default 7, the example in the design);
 *   4. orphans: an object older than the unattached window that no row refers to is removed.
 * No retention period is introduced: dates come from existing rules (purposes.ts). The audit log gets ids and counts, never content.
 */
import { auditAsync } from "../civic/core";
import { retentionPolicy } from "../civic/issues/media";
import { registerJob } from "../civic/jobs";
import { contentDb, contentDbFile } from "./db";
import type { ObjectStore } from "./objectStore";
import { abortOpen } from "./multipart";
import { ownerRowExists } from "./ownerRows";
import { RULES, type Purpose } from "./purposes";
import { MediaRepo, type MediaObjectRow } from "./repo";
import { objectStore, quarantineKey, uploadsEnabled } from "./service";
import fs from "node:fs";

const BATCH = 500;
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** An orphan sweep that would remove more than this many objects in one run stops and reports instead: something other than a leftover is wrong. */
const SWEEP_LIMIT = 200;

export const recoveryDays = (): number => {
  const v = Number(process.env.MEDIA_RECOVERY_DAYS);
  return Number.isFinite(v) && v >= 0 ? v : 7;
};
/** Days a soft-deleted object stays recoverable: none for a citizen's private file. */
export const recoveryWindowDays = (purpose: string): number => (RULES[purpose as Purpose]?.who === "member" ? 0 : recoveryDays());

export interface PurgeReport { retired: number; unattached: number; recovered: number; orphans: number; orphansHeld: number; failed: number }

export interface PurgeDeps { repo?: MediaRepo; store?: ObjectStore }

/**
 * Remove an object's bytes (final file, variants, leftover upload) and then its rows. A store failure keeps the row, so the next run tries again.
 * A taken-down or erased MIGRATED copy whose owning row still exists keeps a tombstone instead: without the row the local file would be served again.
 */
export async function remove(repo: MediaRepo, store: ObjectStore, row: MediaObjectRow): Promise<void> {
  const keys = [quarantineKey(row.id), ...(row.object_key ? [row.object_key] : []), ...(await repo.variants(row.id)).map((v) => v.object_key)];
  await abortOpen(store, row.id); // parts of an upload nobody finished (S-306); throws, so the row is kept and tried again
  for (const k of keys) await store.delete(k);
  for (const o of await store.list(`private/${row.id}.hls`)) await store.delete(o.key); // the segments of the renditions (S-260) have no rows of their own
  if (row.state === "deleted" && row.source_ref && (await ownerRowExists(row.source_ref))) await repo.tombstone(row.id);
  else await repo.hardDelete(row.id);
}

/** A rendition segment (`private/<id>.hls/360p/seg00001.ts`) is known while the object it belongs to still has a row. */
async function derivedOf(repo: MediaRepo, key: string): Promise<boolean> {
  const m = /^private\/([0-9a-f]{32})\.hls\//.exec(key);
  return !!m && !!(await repo.get(m[1]));
}

export async function runMediaPurge(now: Date = new Date(), deps: PurgeDeps = {}): Promise<PurgeReport> {
  const repo = deps.repo ?? new MediaRepo(await contentDb());
  const store = deps.store ?? objectStore();
  const at = now.toISOString();
  const r: PurgeReport = { retired: 0, unattached: 0, recovered: 0, orphans: 0, orphansHeld: 0, failed: 0 };
  const ids: string[] = [];
  const hours = retentionPolicy().unattached_media_hours;

  for (const row of await repo.expiredReady(at, BATCH)) { if (await repo.softDelete(row.id, at)) r.retired++; }

  const purge = async (rows: MediaObjectRow[], counter: "unattached" | "recovered", reason: string): Promise<void> => {
    for (const row of rows) {
      try { await remove(repo, store, row); r[counter]++; ids.push(row.id); await auditAsync("system", "media.purged", "media:" + row.id, { reason, purpose: row.purpose }); }
      catch { r.failed++; }
    }
  };
  await purge(await repo.unattached(new Date(now.getTime() - hours * HOUR).toISOString(), BATCH), "unattached", "unattached");
  // Rows retired a moment ago by step 1 are included here when their window is 0.
  await purge((await repo.deleted(BATCH)).filter((row) => Date.parse(row.deleted_at ?? at) + recoveryWindowDays(row.purpose) * DAY <= now.getTime()), "recovered", "deleted");

  // Orphans. A store with objects and an empty table is a wrong database, not a pile of leftovers: nothing is removed then.
  const cutoff = now.getTime() - hours * HOUR;
  const orphans: string[] = [];
  for (const prefix of ["quarantine", "private", "public"]) {
    for (const o of await store.list(prefix)) {
      if (Date.parse(o.modifiedAt) >= cutoff) continue;
      let known: boolean;
      if (prefix === "quarantine") { const x = await repo.get(o.key.slice("quarantine/".length)); known = !!x && (x.state === "pending" || x.state === "scanning"); }
      else known = (await repo.keyKnown(o.key)) || (await derivedOf(repo, o.key));
      if (!known) orphans.push(o.key);
    }
  }
  if (orphans.length && ((await repo.count()) === 0 || orphans.length > SWEEP_LIMIT)) r.orphansHeld = orphans.length;
  else for (const k of orphans) { try { await store.delete(k); r.orphans++; } catch { r.failed++; } }

  if (r.retired || r.unattached || r.recovered || r.orphans || r.orphansHeld) {
    await auditAsync("system", "media.purge", "media_object", { ...r, ids: ids.slice(0, 100) });
  }
  return r;
}

/** Takedown purge: the bytes and rows of one object go now, with no recovery window (a legal or safety takedown). */
export async function purgeMediaNow(id: string, actor: string, deps: PurgeDeps = {}): Promise<boolean> {
  const repo = deps.repo ?? new MediaRepo(await contentDb());
  const row = await repo.get(id);
  if (!row) return false;
  await repo.softDelete(id, new Date().toISOString()); // a takedown: withdrawn first, so a migrated copy leaves a tombstone
  await remove(repo, deps.store ?? objectStore(), (await repo.get(id))!);
  await auditAsync(actor, "media.purged", "media:" + id, { reason: "takedown", purpose: row.purpose });
  return true;
}

/** The job runs when uploads are on, or when a content database already exists (turning uploads off must not stop retention). */
export const hasContent = (): boolean => uploadsEnabled() || !!process.env.MEDIA_DB_URL || (contentDbFile() !== ":memory:" && fs.existsSync(contentDbFile()));
registerJob({ name: "mediaPurge", intervalMs: HOUR, run: async (now) => (hasContent() ? runMediaPurge(now) : { skipped: true }) });
