/**
 * Readiness of the media storage (S-267): can the object store be read and written, and does the content database answer. Registered by
 * installObservability (server/shared/observability.ts) only when MEDIA_UPLOADS_ENABLED=1, because nothing is created while uploads are off.
 *
 * These checks are NOT required for /readyz by default: with the store down uploads and media reads fail, but the rest of the site serves,
 * so taking every server out of rotation would turn a media problem into an outage. They are reported in /readyz and in the pulse_ready_check
 * gauges, and alert rules watch them. Set READY_REQUIRE_OBJECT_STORE=1 to make a failing check answer 503.
 */
import { registerReadyCheck } from "../obs";
import type { ObjectStore } from "./objectStore";
import { contentDb } from "./db";
import { objectStore, uploadsEnabled } from "./service";

/** A key no upload can have (uploads live under quarantine/, public/, private/). It is written and removed by the check only. */
export const PROBE_KEY = "health/readyz-probe";

/**
 * One probe of an object store: a read (is it reachable and does it answer) on every call, and a small write and delete at most every
 * `writeEveryMs` (default 60 s) so a read-only or full store is noticed without a write on every probe. A failed write is retried on the next probe.
 */
export function objectStoreProbe(store: () => ObjectStore, opts: { writeEveryMs?: number; now?: () => number } = {}): () => Promise<void> {
  const every = opts.writeEveryMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let lastWrite = Number.NEGATIVE_INFINITY;
  return async () => {
    const s = store();
    await s.head(PROBE_KEY);
    if (now() - lastWrite >= every) {
      await s.put(PROBE_KEY, Buffer.from("ok"), { contentType: "text/plain" });
      await s.delete(PROBE_KEY);
      lastWrite = now();
    }
  };
}

/** Registers "objectStore" and "contentStore" when uploads are on. Returns a function that removes both. */
export function registerMediaChecks(env: NodeJS.ProcessEnv = process.env): () => void {
  if (env.MEDIA_UPLOADS_ENABLED !== "1" && !uploadsEnabled()) return () => undefined;
  const required = env.READY_REQUIRE_OBJECT_STORE === "1";
  const off = [
    registerReadyCheck("objectStore", objectStoreProbe(objectStore), { required }),
    registerReadyCheck("contentStore", async () => { await (await contentDb()).get("SELECT COUNT(*) AS n FROM media_object"); }, { required }),
  ];
  return () => { for (const f of off) f(); };
}
