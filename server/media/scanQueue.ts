/**
 * The scan queue (S-306). With MEDIA_SCAN_QUEUE=1 (off by default) completing an upload only QUEUES the scan: the request answers at once with
 * state `scanning`, and this worker does the rest (size, hash, type, scan, metadata removal, storing, `ready`).
 *
 * Each queued upload has a scan state, kept apart from the file's own state:
 *   pending   waiting for a try (or waiting after a try that could not reach a verdict)
 *   clean     scanned and passed: the file became `ready`
 *   infected  the scanner refused the file: it is rejected and its quarantine copy removed
 *   failed    no verdict was ever reached (the scanner was down or broke on every try, or the file was unusable): the file is rejected
 * FAIL CLOSED: nothing is readable until `ready`, and `ready` follows only from `clean`. A scanner that is down, slow or throws never lets a file
 * through; it earns a retry later (MEDIA_SCAN_MAX_ATTEMPTS tries, default 5, spaced 1, 2, 4, 8 minutes) and then `failed`, with the file still hidden.
 * The scanner is whatever is installed (setMediaScanner / MEDIA_SCANNER): this file never decides what is infected.
 *
 * One server at a time (the job runs under the shared lease), and each row is claimed with one conditional UPDATE, so two runs never scan the same file.
 */
import { auditAsync } from "../civic/core";
import { MediaError } from "../civic/issues/media";
import { registerJob } from "../civic/jobs";
import { contentDb } from "./db";
import type { ObjectStore } from "./objectStore";
import { MediaRepo, ScanQueueRepo } from "./repo";
import { objectStore, processClaimed, quarantineKey, Refused, scanQueueEnabled, uploadsEnabled } from "./service";

const MIN = 60_000;
/** A claim this old is taken to belong to a server that died: the row is tried again. */
export const SCAN_CLAIM_STALE_MS = 15 * MIN;
const BATCH = 20;

export const maxScanAttempts = (): number => {
  const v = Number(process.env.MEDIA_SCAN_MAX_ATTEMPTS);
  return Number.isInteger(v) && v >= 1 && v <= 20 ? v : 5;
};
/** Wait before try number `attempts + 1`: 1, 2, 4, 8 minutes. */
export const retryDelayMs = (attempts: number): number => MIN * 2 ** Math.max(0, attempts - 1);

export interface ScanReport { claimed: number; clean: number; infected: number; failed: number; retried: number }

export interface ScanDeps { repo?: MediaRepo; queue?: ScanQueueRepo; store?: ObjectStore }

/** Works the queue once: every upload whose time has come gets one try. */
export async function runScanQueue(now: Date = new Date(), deps: ScanDeps = {}): Promise<ScanReport> {
  const db = await contentDb();
  const repo = deps.repo ?? new MediaRepo(db), queue = deps.queue ?? new ScanQueueRepo(db);
  const store = deps.store ?? objectStore();
  const at = now.toISOString(), staleBefore = new Date(now.getTime() - SCAN_CLAIM_STALE_MS).toISOString();
  const report: ScanReport = { claimed: 0, clean: 0, infected: 0, failed: 0, retried: 0 };
  for (const due of await queue.due(at, staleBefore, BATCH)) {
    if (!(await queue.claim(due.media_id, at, staleBefore))) continue; // another run has it
    report.claimed++;
    const id = due.media_id, attempt = due.attempts + 1;
    const row = await repo.get(id);
    if (!row || row.state !== "scanning") { await queue.finish(id, "failed", at, "not_waiting"); report.failed++; continue; } // taken down or purged meanwhile
    try {
      await processClaimed(repo, store, row, "system", now);
      await queue.finish(id, "clean", at);
      report.clean++;
    } catch (e) {
      const code = e instanceof MediaError && typeof e.extra?.code === "string" ? e.extra.code : "error";
      if (e instanceof Refused) {
        // The FILE is at fault. Infected is the scanner's verdict; any other refusal (wrong size, hash or type, unusable file) is a failure of the upload.
        const infected = code === "scan_rejected";
        await repo.reject(id, code, at);
        await store.delete(quarantineKey(id)).catch(() => undefined);
        await queue.finish(id, infected ? "infected" : "failed", at, code);
        report[infected ? "infected" : "failed"]++;
        continue;
      }
      // No verdict: the scanner or the store could not do its part. Try again later, and give up (file stays hidden) after the limit.
      if (attempt >= maxScanAttempts()) {
        await repo.reject(id, "scan_failed", at); // rejected, never `ready`: fail closed. The quarantine copy stays for an operator until the unattached purge.
        await queue.finish(id, "failed", at, code === "scanner_unavailable" ? code : "scan_error");
        await auditAsync("system", "media.scan_failed", "media:" + id, { attempts: attempt, reason: code === "scanner_unavailable" ? code : "scan_error" });
        report.failed++;
      } else {
        await queue.retryAt(id, new Date(now.getTime() + retryDelayMs(attempt)).toISOString(), at, code === "scanner_unavailable" ? code : "scan_error");
        report.retried++;
      }
    }
  }
  return report;
}

let running: Promise<unknown> = Promise.resolve();
let inFlight = false;
/** Starts a run now, without making the caller wait for it (the request that queued an upload answers first). At most one such run at a time. */
export function kickScanQueue(): void {
  if (inFlight) return;
  inFlight = true;
  running = runScanQueue().catch((e) => console.error("[media] scan queue", (e as Error).message)).finally(() => { inFlight = false; });
}
/** Resolves when the run started by `kickScanQueue` (if any) has finished. For tests. */
export const scanQueueIdle = async (): Promise<void> => { await running; };

registerJob({ name: "mediaScanQueue", intervalMs: MIN, run: async (now) => (uploadsEnabled() && scanQueueEnabled() ? runScanQueue(now) : { skipped: true }) });
