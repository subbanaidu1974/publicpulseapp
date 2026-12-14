/** Which table owns a migrated copy (S-259, S-262): `source_ref` is "<source>:<id of the row there>". Used by the purge and by owners.ts. */
import { identityDb, issuesDb, surveyDb } from "../civic/core/asyncBridge";
import type { Db } from "../data";

/** `live` narrows "the copy may stay published" (a submission that is no longer approved); the row itself may still exist. */
export interface Owner { db: () => Db; table: string; live: string; linked: boolean }
export const OWNERS: Record<string, Owner> = {
  issue_media: { db: issuesDb, table: "issue_media", live: "", linked: false },
  photo_submission: { db: identityDb, table: "photo_submissions", live: " AND status = 'approved'", linked: true },
  consultation_audio: { db: surveyDb, table: "consultation_audio_files", live: "", linked: true },
};

/** True while the owning row exists, whatever its status: its local file may still be there to be served. Throws when the table cannot be read. */
export async function ownerRowExists(sourceRef: string): Promise<boolean> {
  const at = sourceRef.indexOf(":");
  const o = OWNERS[sourceRef.slice(0, at)];
  return !!o && !!(await o.db().get(`SELECT id FROM ${o.table} WHERE id = ?`, [sourceRef.slice(at + 1)]));
}
