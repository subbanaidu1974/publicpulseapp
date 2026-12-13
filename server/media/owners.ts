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
 */
import { auditAsync } from "../civic/core";
import { identityDb, issuesDb, surveyDb } from "../civic/core/asyncBridge";
import type { Db } from "../data";
import { contentDb } from "./db";
import { hasContent, remove } from "./purge";
import { MediaRepo, type MediaObjectRow } from "./repo";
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

export async function purgeOwnerRemoved(now: Date = new Date()): Promise<OwnerPurgeReport> {
  const r: OwnerPurgeReport = { purged: 0, held: 0, failed: 0 };
  if (!hasContent()) return r;
  const repo = new MediaRepo(await contentDb());
  const ids: string[] = [];
  for (const [source, o] of Object.entries(OWNERS)) {
    try {
      const copies = await repo.migrated(source + ":");
      const gone: { row: MediaObjectRow; ref: string }[] = [];
      for (let i = 0; i < copies.length; i += CHUNK) {
        const chunk = copies.slice(i, i + CHUNK).map((row) => ({ row, ref: row.source_ref!.slice(source.length + 1) }));
        const live = new Set((await o.db().all<{ id: string }>(`SELECT id FROM ${o.table} WHERE id IN (${chunk.map(() => "?").join(",")})${o.live}`, chunk.map((c) => c.ref))).map((x) => x.id));
        gone.push(...chunk.filter((c) => !live.has(c.ref)));
      }
      if (gone.length > OWNER_PURGE_LIMIT) { r.held += gone.length; continue; }
      for (const g of gone) {
        try {
          await unlinkOwner(source, g.ref); // first: a row must never point at an object that is gone
          await remove(repo, objectStore(), g.row);
          r.purged++; ids.push(g.row.id);
        } catch { r.failed++; }
      }
    } catch { r.failed++; } // this civic store cannot be read: nothing of it is removed
  }
  if (r.purged || r.held) await auditAsync("system", "media.purge", "media_object", { reason: "owner_removed", ...r, ids: ids.slice(0, 100), at: now.toISOString() });
  return r;
}
