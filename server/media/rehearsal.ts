/**
 * A timed rehearsal of the move to the object store on SYNTHETIC files (S-259). Nothing here reads a real file or row: the source is a generator of
 * invented photos (a counted pattern wrapped as a JPEG, no person, no real picture), handed to the same migration code the real run uses
 * (migrate.ts, through its `readers` option). The report says in its first heading and its header that it is SYNTHETIC, and that the times
 * belong to this machine and this store, not to the production run (wave 9 decision L17).
 */
import crypto from "node:crypto";
import { decryptMedia } from "../civic/issues/media";
import { formatMigrateReport, migrateMedia, rollbackMigration, type MigrateReport } from "./migrate";
import type { ObjectStore } from "./objectStore";
import { MediaRepo } from "./repo";
import type { SourceItem, SourceName, SourceReader } from "./sources";

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const id32 = (n: number): string => crypto.createHash("sha256").update("synthetic-" + n).digest("hex").slice(0, 32);

/** Invented file number n: its bytes depend on n only, so a re-read gives the same file. About `size` bytes. */
export function syntheticBytes(n: number, size = 4096): Buffer {
  const body = Buffer.alloc(Math.max(16, size - 14));
  for (let i = 0; i < body.length; i++) body[i] = (n * 31 + i) % 251;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]), body, Buffer.from([0xff, 0xd9])]);
}

export interface SyntheticOptions { count: number; size?: number; /** list() throws on the page starting at this offset: a run that is killed part way. */ dieAtOffset?: number }

/** A source of `count` invented issue photos (unsealed: the tool then seals them as it does an unencrypted source). */
export function syntheticSource(o: SyntheticOptions): SourceReader {
  return {
    name: "issue_media",
    async list(offset, limit) {
      if (o.dieAtOffset !== undefined && offset >= o.dieAtOffset) throw new Error("SYNTHETIC: the run was killed here");
      const out: SourceItem[] = [];
      for (let n = offset; n < Math.min(o.count, offset + limit); n++) {
        const data = syntheticBytes(n, o.size);
        out.push({
          source: "issue_media", ref: id32(n), mediaId: id32(n), purpose: "issue_photo", mime: "image/jpeg", ownerId: "synthetic-owner", ownerItem: null,
          createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(), retentionUntil: null, sealed: false, expectBytes: data.length, expectSha: sha(data), skip: null,
          read: async () => data, remove: async () => undefined,
        });
      }
      return out;
    },
  };
}

export interface RehearsalResult {
  count: number; bytes: number; storeKind: string;
  firstRun: { ms: number; report: MigrateReport; killed: boolean };
  resumeRun: { ms: number; report: MigrateReport };
  secondRun: { ms: number; report: MigrateReport };
  rows: number; objects: number; checksumMismatches: number;
  rollback: { ms: number; removed: number; failed: number; kept: number };
}

const time = async <T,>(f: () => Promise<T>): Promise<{ ms: number; value: T }> => { const t = Date.now(); const value = await f(); return { ms: Date.now() - t, value }; };

/**
 * Move `count` invented files, killing the first run part way (at `killAt`, a multiple of 200), resume, run again (everything already done), count rows
 * and objects, re-read every copy and compare its checksum, then roll everything back. Leaves nothing behind in the store or the content database.
 */
export async function runRehearsal(store: ObjectStore, repo: MediaRepo, o: { count: number; size?: number; killAt?: number; now?: Date }): Promise<RehearsalResult> {
  const common = { store, repo, now: o.now ?? new Date(), apply: true, sources: ["issue_media"] as SourceName[] };
  const killAt = o.killAt ?? Math.floor(o.count / 400) * 200;
  const killed = killAt > 0 && killAt < o.count;
  const first = await time(async () => {
    try { return await migrateMedia({ ...common, readers: { issue_media: syntheticSource({ count: o.count, size: o.size, dieAtOffset: killed ? killAt : undefined }) } }); }
    catch { return null; }
  });
  const rowsAfterKill = (await repo.migrated("issue_media:")).length;
  const resume = await time(() => migrateMedia({ ...common, readers: { issue_media: syntheticSource({ count: o.count, size: o.size }) } }));
  const again = await time(() => migrateMedia({ ...common, readers: { issue_media: syntheticSource({ count: o.count, size: o.size }) } }));
  const rows = await repo.migrated("issue_media:");
  let mismatches = 0, objects = 0, bytes = 0;
  for (const row of rows) {
    const stored = row.object_key ? await store.get(row.object_key) : null;
    if (!stored) { mismatches++; continue; }
    objects++;
    try { const plain = decryptMedia(stored, row.id); bytes += plain.length; if (sha(plain) !== row.sha256) mismatches++; } catch { mismatches++; }
  }
  const back = await time(() => rollbackMigration({ store, repo, sources: ["issue_media"], readers: { issue_media: syntheticSource({ count: o.count, size: o.size }) } }));
  void rowsAfterKill;
  return {
    count: o.count, bytes, storeKind: store.kind,
    firstRun: { ms: first.ms, report: first.value ?? { mode: "apply", sources: {}, verified: null }, killed: first.value === null },
    resumeRun: { ms: resume.ms, report: resume.value }, secondRun: { ms: again.ms, report: again.value },
    rows: rows.length, objects, checksumMismatches: mismatches,
    rollback: { ms: back.ms, ...back.value },
  };
}

const rate = (n: number, ms: number): string => (ms > 0 ? `${Math.round((n / ms) * 1000)} files per second` : "too fast to measure");

/** The report. First heading and header both say SYNTHETIC (L17). */
export function formatRehearsal(r: RehearsalResult, meta: { store: string; when: Date }): string {
  const s = (x: MigrateReport) => x.sources.issue_media;
  return [
    "# SYNTHETIC media migration rehearsal",
    "",
    `SYNTHETIC. Invented files, no real person, no real data. Run ${meta.when.toISOString()} on one development machine against ${meta.store}.`,
    "The times below belong to this machine and this store. They are NOT a forecast of the production run, which has not been done.",
    "",
    "## What was done",
    `- ${r.count} invented photos (about ${Math.round(r.bytes / r.count)} bytes each, ${r.bytes} bytes in all), moved by the same code the real tool uses.`,
    `- First run ${r.firstRun.killed ? "was killed part way (a simulated crash)" : "was not interrupted"}: ${r.firstRun.ms} ms.`,
    `- Resume run: ${r.resumeRun.ms} ms, moved ${s(r.resumeRun.report)?.migrated ?? 0}, found ${s(r.resumeRun.report)?.alreadyDone ?? 0} already done, failed ${s(r.resumeRun.report)?.failed ?? 0}. (${rate(s(r.resumeRun.report)?.migrated ?? 0, r.resumeRun.ms)})`,
    `- Second full run: ${r.secondRun.ms} ms, moved ${s(r.secondRun.report)?.migrated ?? 0}, already done ${s(r.secondRun.report)?.alreadyDone ?? 0}.`,
    `- Rollback: ${r.rollback.ms} ms, removed ${r.rollback.removed}, kept ${r.rollback.kept}, failed ${r.rollback.failed}.`,
    "",
    "## Counts and checksums",
    `- Rows in the content database: ${r.rows} of ${r.count}.`,
    `- Objects found in the store: ${r.objects} of ${r.count}.`,
    `- Copies whose checksum differs from the recorded one: ${r.checksumMismatches}.`,
    "",
    "## Resume report as the tool prints it",
    "```",
    formatMigrateReport(r.resumeRun.report),
    "```",
    "",
  ].join("\n");
}
