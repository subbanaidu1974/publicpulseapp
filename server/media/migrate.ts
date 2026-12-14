/**
 * Moving the files that exist today into the object store (S-259, docs/backend/MEDIA_STORAGE.md section 9).
 *
 *   dry run (default)  reads every row and file, decrypts, checks size and hash, writes nothing
 *   apply              the same checks, then copies: object written, read back and checked, row added (`ready`, with its source in `source_ref`)
 *   rollback           removes what the tool copied (objects and rows). It never touches a local file or an owning row.
 *
 * These steps never delete or change a local file (removing them is the separate finalize step, finalize.ts). An apply points the owning photo submission or recording at its object (`media_id`, owners.ts);
 * an issue already refers to its file by the same id. The serving routes read the copy first and fall back to the local file (serve.ts). Run it twice: the second run finds everything done and reports it. Counts and checksums are checked after an apply.
 * Issue media files are re-encrypted with a fresh IV under the same key; the other two sources are encrypted for the first time where the
 * purpose requires it (consultation audio). Upload type rules are not applied: these files already exist.
 */
import crypto from "node:crypto";
import { decryptMedia, encryptMedia } from "../civic/issues/media";
import { contentDb } from "./db";
import { localMatches, storedMatches } from "./finalize";
import type { ObjectStore } from "./objectStore";
import { linkOwner, unlinkOwner } from "./owners";
import { extFor, RULES } from "./purposes";
import { remove } from "./purge";
import { MediaRepo } from "./repo";
import { objectStore, openSealed } from "./service";
import { SOURCES, SOURCE_NAMES, sourceRef, type SourceItem, type SourceName, type SourceReader } from "./sources";

const PAGE = 200;
const sha256 = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

export interface SourceReport {
  seen: number; migrated: number; wouldMigrate: number; alreadyDone: number; failed: number; bytes: number;
  skipped: Record<string, number>;
  /** Reasons for failures, by code, so a person can see what to fix. */
  problems: Record<string, number>;
}
export interface MigrateReport {
  mode: "dry-run" | "apply";
  sources: Partial<Record<SourceName, SourceReport>>;
  /** After an apply: every migrated row of the chosen sources re-read from the store and compared with its recorded sha256. */
  verified: { checked: number; mismatches: string[] } | null;
}
export interface MigrateOptions {
  apply?: boolean;
  sources?: SourceName[];
  /** Stop after this many rows per source (a trial run on a few). */
  limit?: number;
  now?: Date;
  store?: ObjectStore;
  repo?: MediaRepo;
  readers?: Partial<Record<SourceName, SourceReader>>;
}

const empty = (): SourceReport => ({ seen: 0, migrated: 0, wouldMigrate: 0, alreadyDone: 0, failed: 0, bytes: 0, skipped: {}, problems: {} });
const bump = (o: Record<string, number>, k: string): void => { o[k] = (o[k] ?? 0) + 1; };

class Problem extends Error { constructor(public code: string) { super(code); } }

/** Open the file as the plain bytes it holds, and check it against what the source row says about it. */
async function checked(item: SourceItem): Promise<Buffer> {
  const raw = await item.read();
  if (!raw) throw new Problem("missing_file");
  let plain: Buffer;
  if (item.sealed) {
    try { plain = decryptMedia(raw, item.mediaId); } catch { throw new Problem("decrypt_failed"); }
  } else plain = raw;
  if (!plain.length) throw new Problem("empty_file");
  if (item.expectBytes !== null && plain.length !== item.expectBytes) throw new Problem("size_mismatch");
  if (item.expectSha !== null && sha256(plain) !== item.expectSha) throw new Problem("hash_mismatch");
  return plain;
}

export async function migrateMedia(o: MigrateOptions = {}): Promise<MigrateReport> {
  const apply = o.apply === true;
  const repo = o.repo ?? new MediaRepo(await contentDb());
  const store = o.store ?? objectStore();
  const at = (o.now ?? new Date()).toISOString();
  const report: MigrateReport = { mode: apply ? "apply" : "dry-run", sources: {}, verified: null };

  for (const name of o.sources ?? [...SOURCE_NAMES]) {
    const rep = (report.sources[name] = empty());
    const src = o.readers?.[name] ?? SOURCES[name];
    for (let offset = 0; ; offset += PAGE) {
      const items = await src.list(offset, PAGE);
      for (const item of items) {
        if (o.limit !== undefined && rep.seen >= o.limit) break;
        rep.seen++;
        if (item.skip) { bump(rep.skipped, item.skip); continue; }
        // Past its retention date the source's own purge removes it: copying it would keep what the rule says to delete.
        if (item.retentionUntil && item.retentionUntil <= at) { bump(rep.skipped, "past_retention"); continue; }
        try {
          const ref = sourceRef(item.source, item.ref);
          const done = await repo.bySource(ref);
          // After the finalize step the local file is gone and the copy is the file: it still has to read back right.
          if (done && done.state === "ready" && !(await item.read())) {
            if (!(await storedMatches(store, done))) throw new Problem("copy_not_verified");
            rep.alreadyDone++;
            continue;
          }
          // Taken down or erased after finalize: there is no local file to check and nothing to copy, which is not a failure.
          if (done && done.state === "deleted" && !(await item.read())) { bump(rep.skipped, "withdrawn"); continue; }
          const plain = await checked(item);
          if (done) {
            // Already copied: it still has to be the same bytes.
            if (done.sha256 !== sha256(plain)) throw new Problem("changed_since_copy");
            if (apply && done.state === "ready") await linkOwner(item.source, item.ref, done.id); // rows copied before the column existed
            rep.alreadyDone++;
            continue;
          }
          if (!apply) { rep.wouldMigrate++; rep.bytes += plain.length; continue; }
          const rule = RULES[item.purpose];
          const digest = sha256(plain);
          // Submitted photos stay private (D5): they are served by their own route, never by a public link.
          const key = rule.visibility === "public" && item.source !== "photo_submission" ? `public/${digest}-${item.mediaId}.${extFor(item.mime)}` : `private/${item.mediaId}`;
          const stored = rule.appEncrypt ? encryptMedia(plain, item.mediaId) : plain;
          await store.put(key, stored, { contentType: item.mime });
          const back = await store.get(key);
          let backPlain: Buffer | null = null;
          try { backPlain = back && (rule.appEncrypt ? openSealed(back, item.mediaId) : back); } catch { backPlain = null; }
          if (!backPlain || sha256(backPlain) !== digest) { await store.delete(key); throw new Problem("copy_not_verified"); }
          try {
            await repo.insertMigrated({
              id: item.mediaId, owner_id: item.ownerId, purpose: item.purpose, content_type: item.mime, size_bytes: plain.length, sha256: digest, owner_item: item.ownerItem,
              object_key: key, created_at: item.createdAt, completed_at: at, retention_until: item.retentionUntil, source_ref: ref,
            });
          } catch (e) { await store.delete(key); throw e; }
          await linkOwner(item.source, item.ref, item.mediaId);
          rep.migrated++; rep.bytes += plain.length;
        } catch (e) {
          rep.failed++;
          bump(rep.problems, e instanceof Problem ? e.code : "error");
        }
      }
      if (items.length < PAGE || (o.limit !== undefined && rep.seen >= o.limit)) break;
    }
  }

  if (apply) {
    const mismatches: string[] = [];
    let n = 0;
    for (const row of await repo.migrated(null)) {
      if (row.state === "deleted" || !(o.sources ?? SOURCE_NAMES).some((s) => row.source_ref!.startsWith(s + ":"))) continue; // a taken-down copy has nothing to verify
      n++;
      const obj = row.object_key ? await store.get(row.object_key) : null;
      const rule = RULES[row.purpose as keyof typeof RULES];
      let ok: boolean;
      try { ok = !!obj && sha256(rule.appEncrypt ? openSealed(obj, row.id) : obj) === row.sha256; } catch { ok = false; }
      if (!ok) mismatches.push(row.source_ref!);
    }
    report.verified = { checked: n, mismatches };
  }
  return report;
}

/**
 * Remove what the tool copied (all sources, or the chosen ones) and clear `media_id` on the owning rows. Local files are not touched.
 * A copy is KEPT when its owning row still exists and either the local file is missing or differs (after finalize it is the only copy), or the
 * copy was taken down or erased (its row is what stops the local file being served).
 */
export async function rollbackMigration(o: { sources?: SourceName[]; store?: ObjectStore; repo?: MediaRepo; readers?: Partial<Record<SourceName, SourceReader>> } = {}): Promise<{ removed: number; failed: number; kept: number }> {
  const repo = o.repo ?? new MediaRepo(await contentDb());
  const store = o.store ?? objectStore();
  let removed = 0, failed = 0, kept = 0;
  for (const name of o.sources ?? SOURCE_NAMES) {
    const rows = await repo.migrated(name + ":");
    if (!rows.length) continue;
    const owners = new Map<string, SourceItem>();
    const src = o.readers?.[name] ?? SOURCES[name];
    for (let offset = 0; ; offset += PAGE) {
      const items = await src.list(offset, PAGE);
      for (const item of items) owners.set(item.ref, item);
      if (items.length < PAGE) break;
    }
    for (const row of rows) {
      const ref = row.source_ref!.slice(name.length + 1);
      try {
        const item = owners.get(ref);
        if (item && (row.state === "deleted" || (row.state === "ready" && !(await localMatches(item, row))))) { kept++; continue; }
        await unlinkOwner(name, ref); await remove(repo, store, row); removed++;
      } catch { failed++; }
    }
  }
  return { removed, failed, kept };
}

export function formatMigrateReport(r: MigrateReport): string {
  const lines = [`media migration: ${r.mode}`];
  for (const [name, s] of Object.entries(r.sources) as [SourceName, SourceReport][]) {
    lines.push(`  ${name}: seen ${s.seen}, ${r.mode === "apply" ? `migrated ${s.migrated}` : `would migrate ${s.wouldMigrate}`}, already done ${s.alreadyDone}, failed ${s.failed}, ${s.bytes} bytes`);
    for (const [k, v] of Object.entries(s.skipped)) lines.push(`    skipped ${k}: ${v}`);
    for (const [k, v] of Object.entries(s.problems)) lines.push(`    problem ${k}: ${v}`);
  }
  if (r.verified) lines.push(`  verified ${r.verified.checked} copied object(s): ${r.verified.mismatches.length === 0 ? "all checksums match" : "MISMATCH " + r.verified.mismatches.join(", ")}`);
  return lines.join("\n");
}
