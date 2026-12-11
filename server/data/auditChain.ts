/**
 * The hash chain of the audit log (S-253): pure functions shared by the synchronous core writer (server/civic/core) and the data-layer
 * repository (repos/audit.ts), so both produce the same bytes. Changing anything here breaks verification of every existing log.
 *
 * Row hash = sha256(prev_hash + canonicalJSON({seq, ts, action, actor_d, object_d, meta_d})).
 */
import crypto from "node:crypto";

export const AUDIT_GENESIS = "0".repeat(64);
export const AUDIT_REDACTED = "[redacted]";
/**
 * `redacted` value of a row of the FROZEN SQLite audit log that was blanked by an erasure after the log moved to the data layer. That file can no
 * longer take an `audit.redact` entry (appending would fork it from the live chain), so the record of such a row is the `audit.redact` entry of
 * the live log. 1 keeps meaning "recorded in this same chain".
 */
export const AUDIT_REDACTED_FROZEN = 2;

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

export interface AuditHashed { seq: number; ts: string; action: string; actor_d: string; object_d: string; meta_d: string }

export function auditRowHash(prev: string, r: AuditHashed): string {
  return crypto.createHash("sha256").update(prev + canonicalJson({ seq: r.seq, ts: r.ts, action: r.action, actor_d: r.actor_d, object_d: r.object_d, meta_d: r.meta_d })).digest("hex");
}
