/**
 * Erasing a person's media (S-262, wave 2). A member's own files (issue photos, consultation audio) are owned by a keyed pseudonym per upload
 * (`mediaOwnerPseudonym`); the identity store keeps the way back as encrypted `issue_links` of kind "media". When an account is erased those
 * pseudonyms are collected BEFORE the links go (the existing subject provider for the issues store already includes them) and handed to the
 * store hooks of the erasure outbox. This is the media hook:
 *
 *   1. in the erasure outbox step: every row owned by one of the pseudonyms is marked erased and soft-deleted at once (unreadable, owner unlinked,
 *      state `deleted`). One quick UPDATE on the content database; no file is touched inside the hook (the hook runs inside a store transaction,
 *      where disk and network work does not belong).
 *   2. the bytes and rows are removed by `purgeErased`, run by the job `mediaErasedPurge` every 5 minutes and by the hourly `mediaPurge`
 *      (a citizen's file has no recovery window). The audit log gets counts, never ids of people or content.
 *
 * The hook is idempotent and throws when the content database cannot be reached, so the outbox row stays and is retried (nothing is reported done
 * while media was skipped). It is registered on the `issues` store because that is the keyspace the pseudonyms belong to; the content database is
 * a store of its own that the framework does not know, which is why the work is two-step rather than a transaction across both.
 *
 * The synchronous outbox drain cannot reach the (asynchronous) content database. While a content database is in use it therefore REFUSES, and the
 * outbox row stays pending until the asynchronous drain runs (the HTTP erasure and the `retryErasureOutbox` job use it). Without a content database
 * (uploads never enabled) the synchronous hook has nothing to do and passes.
 */
import { registerStoreErasureHook, registerStoreErasureHookAsync, auditAsync } from "../civic/core";
import { registerJob } from "../civic/jobs";
import { contentDb } from "./db";
import { hasContent, remove } from "./purge";
import { MediaRepo } from "./repo";
import { objectStore } from "./service";

export const HOOK = "media.objects";
const BATCH = 200;

/** Marks every object owned by one of the pseudonyms as erased. Returns how many rows changed. Idempotent. */
export async function eraseOwners(subjects: string[], now: Date = new Date()): Promise<number> {
  if (!subjects.length || !hasContent()) return 0;
  const n = await new MediaRepo(await contentDb()).eraseOwners(subjects, now.toISOString());
  if (n) await auditAsync("system", "media.erased", "media_object", { count: n });
  return n;
}

/** Removes the bytes and rows of erased objects. A store failure keeps the row for the next run. */
export async function purgeErased(now: Date = new Date(), deps: { repo?: MediaRepo } = {}): Promise<{ purged: number; failed: number }> {
  if (!deps.repo && !hasContent()) return { purged: 0, failed: 0 };
  const repo = deps.repo ?? new MediaRepo(await contentDb());
  const store = objectStore();
  let purged = 0, failed = 0;
  for (const row of await repo.erased(BATCH)) {
    try { await remove(repo, store, row); purged++; } catch { failed++; }
  }
  if (purged) await auditAsync("system", "media.purge", "media_object", { reason: "erasure", purged, at: now.toISOString() });
  return { purged, failed };
}

registerStoreErasureHook("issues", HOOK, () => {
  if (hasContent()) throw new Error("media files of an erased account need the asynchronous erasure drain; the row stays pending until it runs");
});
registerStoreErasureHookAsync("issues", HOOK, async (subjects) => { await eraseOwners(subjects); });
registerJob({ name: "mediaErasedPurge", intervalMs: 5 * 60_000, run: async (now) => purgeErased(now) });
