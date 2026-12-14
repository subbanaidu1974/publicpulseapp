/**
 * The bucket rules the media store relies on (S-257, S-262, docs/backend/MEDIA_STORAGE.md): versioning on, and old versions removed after 7 days.
 * Proven against MinIO only. A provider with its own lifecycle format (Google Cloud Storage does not take this document) needs its own commands.
 */
import type { S3ObjectStore } from "./s3Store";

export const RULE_ID = "pp-noncurrent-versions";
export const NONCURRENT_DAYS = 7;

export interface BucketReport { versioning: string | null; rules: { id: string; enabled: boolean; noncurrentDays: number | null }[]; ok: boolean; problems: string[]; changed: string[] }

/** Reads the two settings and, with `apply`, sets what is missing. Rules somebody else made are never replaced. */
export async function bucketRules(store: S3ObjectStore, apply: boolean): Promise<BucketReport> {
  const changed: string[] = [];
  let versioning = await store.versioningStatus();
  let rules = await store.lifecycleRules();
  const foreign = rules.filter((r) => r.id !== RULE_ID);
  const wanted = (): boolean => rules.some((r) => r.enabled && r.noncurrentDays === NONCURRENT_DAYS);
  if (apply) {
    if (versioning !== "Enabled") { await store.enableVersioning(); changed.push("versioning"); versioning = await store.versioningStatus(); }
    if (!wanted() && !foreign.length) { await store.putNoncurrentExpiry(RULE_ID, NONCURRENT_DAYS); changed.push("lifecycle"); rules = await store.lifecycleRules(); }
  }
  const problems: string[] = [];
  if (versioning !== "Enabled") problems.push("versioning is not on");
  if (!wanted()) problems.push(`no enabled rule removes old versions after ${NONCURRENT_DAYS} days` + (foreign.length ? "; the bucket has other lifecycle rules, so add it by hand" : ""));
  return { versioning, rules, ok: problems.length === 0, problems, changed };
}
