/**
 * The last step of the migration (S-259, docs/backend/MEDIA_STORAGE.md section 9): remove the LOCAL copy of a file whose copy in the object store
 * has been verified and whose rollback window is over. A dry run unless `apply`. There is no default window: the operator states it.
 *
 * A local file is removed only when all of these hold at that moment: its source is served from the store (SERVED_FROM_STORE); its owning row
 * and copy exist and the copy is `ready`; the local file still opens and matches; the stored object, read back now, hashes to the same; and the
 * copy is at least the window old.
 */
import crypto from "node:crypto";
import { auditAsync } from "../civic/core";
import { decryptMedia } from "../civic/issues/media";
import { contentDb } from "./db";
import type { ObjectStore } from "./objectStore";
import { RULES, type Purpose } from "./purposes";
import { MediaRepo, type MediaObjectRow } from "./repo";
import { SOURCES, SOURCE_NAMES, sourceRef, type SourceItem, type SourceName, type SourceReader } from "./sources";
import { objectStore } from "./storeSelect";

/**
 * Sources whose every reading route asks the store first (serve.ts). A source is added here only when that is true: finalize refuses the others,
 * since removing their local files would break a page.
 */
export const SERVED_FROM_STORE: readonly SourceName[] = ["issue_media", "photo_submission", "consultation_audio"];

const DAY = 86_400_000;
const sha256 = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

/** True when the local file is there, opens, and holds the bytes the copy recorded. */
export async function localMatches(item: SourceItem, row: MediaObjectRow): Promise<boolean> {
  const raw = await item.read();
  if (!raw) return false;
  try { return sha256(item.sealed ? decryptMedia(raw, item.mediaId) : raw) === row.sha256; } catch { return false; }
}
/** True when the stored object, read now, holds the bytes the row recorded. */
export async function storedMatches(store: ObjectStore, row: MediaObjectRow): Promise<boolean> {
  const obj = row.object_key ? await store.get(row.object_key) : null;
  if (!obj) return false;
  try { return sha256(RULES[row.purpose as Purpose].appEncrypt ? decryptMedia(obj, row.id) : obj) === row.sha256; } catch { return false; }
}

export interface FinalizeSourceReport {
  seen: number; removed: number; wouldRemove: number; alreadyRemoved: number; failed: number;
  /** Local files kept, by reason. */
  kept: Record<string, number>;
  /** Set when nothing of this source may be removed at all (it is not in SERVED_FROM_STORE). */
  refused: "not_served_from_store" | null;
}
export interface FinalizeReport { mode: "dry-run" | "apply"; windowDays: number | null; sources: Partial<Record<SourceName, FinalizeSourceReport>> }
export interface FinalizeOptions {
  /** Which sources are served from the store; only tests change it. */
  served?: readonly SourceName[];
  apply?: boolean; windowDays?: number; sources?: SourceName[]; now?: Date; store?: ObjectStore; repo?: MediaRepo; readers?: Partial<Record<SourceName, SourceReader>>;
}

export async function finalizeMigration(o: FinalizeOptions = {}): Promise<FinalizeReport> {
  const apply = o.apply === true;
  const windowDays = o.windowDays !== undefined && Number.isFinite(o.windowDays) && o.windowDays >= 0 ? o.windowDays : null;
  if (apply && windowDays === null) throw new Error("state the rollback window in days before removing local copies");
  const repo = o.repo ?? new MediaRepo(await contentDb());
  const store = o.store ?? objectStore();
  const now = (o.now ?? new Date()).getTime();
  const report: FinalizeReport = { mode: apply ? "apply" : "dry-run", windowDays, sources: {} };

  for (const name of o.sources ?? [...SOURCE_NAMES]) {
    const rep: FinalizeSourceReport = (report.sources[name] = { seen: 0, removed: 0, wouldRemove: 0, alreadyRemoved: 0, failed: 0, kept: {}, refused: null });
    if (!(o.served ?? SERVED_FROM_STORE).includes(name)) { rep.refused = "not_served_from_store"; continue; }
    const src = o.readers?.[name] ?? SOURCES[name];
    const keep = (why: string): void => { rep.kept[why] = (rep.kept[why] ?? 0) + 1; };
    for (let offset = 0; ; offset += 200) {
      const items = await src.list(offset, 200);
      for (const item of items) {
        rep.seen++;
        try {
          const row = await repo.bySource(sourceRef(name, item.ref));
          if (!row) { keep("not_copied"); continue; }
          if (row.state !== "ready") { keep("copy_not_ready"); continue; }
          if (!(await item.read())) { rep.alreadyRemoved++; continue; }
          if (!(await localMatches(item, row))) { keep("local_differs_from_copy"); continue; }
          if (!(await storedMatches(store, row))) { keep("copy_not_verified"); continue; }
          if (windowDays === null) { keep("window_not_set"); continue; }
          if (Date.parse(row.completed_at!) + windowDays * DAY > now) { keep("in_rollback_window"); continue; }
          if (!apply) { rep.wouldRemove++; continue; }
          await item.remove();
          rep.removed++;
        } catch { rep.failed++; }
      }
      if (items.length < 200) break;
    }
    if (rep.removed) await auditAsync("system", "media.local_removed", "media_object", { source: name, count: rep.removed, window_days: windowDays });
  }
  return report;
}

export function formatFinalizeReport(r: FinalizeReport): string {
  const lines = [`media finalize (remove local copies): ${r.mode}, rollback window ${r.windowDays === null ? "not set" : r.windowDays + " day(s)"}`];
  for (const [name, s] of Object.entries(r.sources)) {
    if (s.refused) { lines.push(`  ${name}: refused, it is not yet served from the object store; local files stay`); continue; }
    lines.push(`  ${name}: seen ${s.seen}, ${r.mode === "apply" ? `removed ${s.removed}` : `would remove ${s.wouldRemove}`}, already removed ${s.alreadyRemoved}, failed ${s.failed}`);
    for (const [k, v] of Object.entries(s.kept)) lines.push(`    kept ${k}: ${v}`);
  }
  return lines.join("\n");
}
