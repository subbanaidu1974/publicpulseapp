/**
 * The owning rows of copied media (S-262, docs/backend/MEDIA_STORAGE.md sections 7 and 9).
 *
 * `linkOwner` points a photo submission or a consultation recording at its media object (`media_id`). An issue needs no column: its
 * `photo_ref` is already "media:<id>", and a copied issue file keeps that id.
 *
 * `purgeOwnerRemoved` removes the copy when the owning row is gone: an upload row deleted (retention, profile photo replaced or removed), a
 * recording replaced, or a photo submission that is no longer approved (only approved photos are public material). It compares the two sides
 * instead of hooking each delete, because the owning row and the object are in different databases: a run that fails is simply done again.
 * Account erasure does not wait for this (erasure.ts). Nothing here deletes an issue or a consultation; no code path does.
 *
 * Two holds, per source, for a civic database that is wrong rather than cleaned up:
 *   - the owner table has no rows at all while copies are due to go (a new or wrong database). Nothing overrides this one.
 *   - more than OWNER_PURGE_LIMIT copies would go in one run. An operator who has checked the database names the source in
 *     PP_MEDIA_OWNER_PURGE_ALLOW (unset by default).
 * A hold is audited when it starts or changes, not on every run (remembered per process).
 */
import crypto from "node:crypto";
import { auditAsync } from "../civic/core";
import { identityDb, issuesDb, surveyDb } from "../civic/core/asyncBridge";
import type { Db } from "../data";
import { contentDb } from "./db";
import { hasContent, remove } from "./purge";
import { MediaRepo, type MediaObjectRow } from "./repo";
import { restorePhotoFile } from "./sources";
import { objectStore } from "./service";

const CHUNK = 500;
/** More removals than this from one source in one run are not made: a wrong or empty civic database is more likely than that many leftovers. */
export const OWNER_PURGE_LIMIT = 200;

interface Owner { db: () => Db; table: string; live: string; linked: boolean }
const OWNERS: Record<string, Owner> = {
  issue_media: { db: issuesDb, table: "issue_media", live: "", linked: false },
  photo_submission: { db: identityDb, table: "photo_submissions", live: " AND status = 'approved'", linked: true },
  consultation_audio: { db: surveyDb, table: "consultation_audio_files", live: "", linked: true },
};

export async function linkOwner(source: string, ref: string, mediaId: string): Promise<void> {
  const o = OWNERS[source];
  if (o?.linked) await o.db().run(`UPDATE ${o.table} SET media_id = ? WHERE id = ?`, [mediaId, ref]);
}
export async function unlinkOwner(source: string, ref: string): Promise<void> {
  const o = OWNERS[source];
  if (o?.linked) await o.db().run(`UPDATE ${o.table} SET media_id = NULL WHERE id = ?`, [ref]);
}

export interface OwnerPurgeReport { purged: number; held: number; failed: number }

/** source -> what was last audited as held there. */
const audited = new Map<string, string>();
export const resetOwnerPurgeHolds = (): void => audited.clear();

/** Sources whose limit the operator has lifted: PP_MEDIA_OWNER_PURGE_ALLOW, comma separated. */
const allowed = (): Set<string> => new Set((process.env.PP_MEDIA_OWNER_PURGE_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean));

/** A submission that is only no longer approved keeps its picture: the local file is written back first, if finalize had removed it. */
async function keepLocalPhoto(row: MediaObjectRow, ref: string): Promise<void> {
  const data = row.object_key ? await objectStore().get(row.object_key) : null;
  if (!data) return; // nothing left to keep
  if (crypto.createHash("sha256").update(data).digest("hex") !== row.sha256) throw new Error("the stored photo does not match its checksum"); // kept for a person to look at
  await restorePhotoFile(ref, data);
}

export async function purgeOwnerRemoved(now: Date = new Date()): Promise<OwnerPurgeReport> {
  const r: OwnerPurgeReport = { purged: 0, held: 0, failed: 0 };
  if (!hasContent()) return r;
  const repo = new MediaRepo(await contentDb());
  const ids: string[] = [];
  const holds: { source: string; reason: "owner_table_empty" | "over_limit"; count: number; key: string }[] = [];
  const allow = allowed();
  for (const [source, o] of Object.entries(OWNERS)) {
    try {
      const copies = await repo.migrated(source + ":");
      const gone: { row: MediaObjectRow; ref: string }[] = [];
      for (let i = 0; i < copies.length; i += CHUNK) {
        const chunk = copies.slice(i, i + CHUNK).map((row) => ({ row, ref: row.source_ref!.slice(source.length + 1) }));
        const live = new Set((await o.db().all<{ id: string }>(`SELECT id FROM ${o.table} WHERE id IN (${chunk.map(() => "?").join(",")})${o.live}`, chunk.map((c) => c.ref))).map((x) => x.id));
        gone.push(...chunk.filter((c) => !live.has(c.ref)));
      }
      const reason = !gone.length ? null
        : !(await o.db().get(`SELECT id FROM ${o.table} LIMIT 1`)) ? "owner_table_empty" as const
        : gone.length > OWNER_PURGE_LIMIT && !allow.has(source) ? "over_limit" as const : null;
      if (reason) {
        r.held += gone.length;
        const key = reason + ":" + crypto.createHash("sha256").update(gone.map((g) => g.row.id).sort().join()).digest("hex");
        if (audited.get(source) !== key) holds.push({ source, reason, count: gone.length, key });
        continue;
      }
      audited.delete(source); // no hold now: the next one is news again
      for (const g of gone) {
        try {
          if (source === "photo_submission") await keepLocalPhoto(g.row, g.ref);
          await unlinkOwner(source, g.ref); // first: a row must never point at an object that is gone
          await remove(repo, objectStore(), g.row);
          r.purged++; ids.push(g.row.id);
        } catch { r.failed++; }
      }
    } catch { r.failed++; } // this civic store cannot be read: nothing of it is removed
  }
  if (r.purged || holds.length) {
    await auditAsync("system", "media.purge", "media_object", { reason: "owner_removed", ...r, holds: holds.map(({ source, reason, count }) => ({ source, reason, count })), ids: ids.slice(0, 100), at: now.toISOString() });
  }
  for (const h of holds) audited.set(h.source, h.key); // only once it is written
  return r;
}
