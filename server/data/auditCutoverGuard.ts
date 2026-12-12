import fs from "node:fs";
import path from "node:path";
import { AUDIT_GENESIS } from "./auditChain";
import type { Db } from "./types";

/**
 * One-way guard of the audit cutover (S-253). After the audit log has moved to the data layer, the SQLite audit file is FROZEN at the cutover head.
 * A start with PP_AUDIT_STORE unset would write new entries into that frozen file: two histories, a forked chain, and the next `data` start would
 * refuse. This guard stops that start instead. Two independent signals, either one stops it:
 *
 *   1. A marker file, written by `recordAuditCutover` after a start with PP_AUDIT_STORE=data passed every check. Default `data/audit-cutover.json`,
 *      or PP_AUDIT_CUTOVER_MARKER. It holds the time and the head at that moment, no personal data.
 *   2. The data-layer database itself: with PP_DB_AUDIT_URL set, its head is ahead of the frozen SQLite store (read-only probe; an unreachable
 *      database is not a reason to stop, the marker is the primary signal).
 *
 * A deliberate rollback is the owner's decision after restoring the SQLite log from a backup taken before the cutover: delete the marker file named in
 * the message. Nothing here deletes it. The marker never turns the switch on; it only refuses the OFF state.
 * Wiring (server.ts): `await assertAuditNotCutOver(...)` before `enableAuditStore()` and `recordAuditCutover(...)` after a successful `data` start.
 */
export class AuditCutOverRefused extends Error {
  constructor(message: string) { super(`audit store start refused: ${message}`); this.name = "AuditCutOverRefused"; }
}

interface Head { seq: number; hash: string }
export interface CutoverMarker { cutOverAt: string; seq: number; hash: string }
type Env = Record<string, string | undefined>;

export const cutoverMarkerPath = (env: Env = process.env): string => path.resolve(env.PP_AUDIT_CUTOVER_MARKER?.trim() || "data/audit-cutover.json");

export function readCutoverMarker(env: Env = process.env): CutoverMarker | null {
  const file = cutoverMarkerPath(env);
  if (!fs.existsSync(file)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CutoverMarker>;
    if (typeof j.cutOverAt === "string") return { cutOverAt: j.cutOverAt, seq: Number(j.seq) || 0, hash: String(j.hash ?? "") };
  } catch { /* unreadable: treated as present below */ }
  return { cutOverAt: "unknown (marker file unreadable)", seq: 0, hash: "" };
}

/** Writes the marker after a successful `data` start. Keeps the first time and head if one exists (the cutover moment, not the latest restart). */
export function recordAuditCutover(head: Head, env: Env = process.env, now: () => Date = () => new Date()): CutoverMarker {
  const existing = readCutoverMarker(env);
  if (existing) return existing;
  const file = cutoverMarkerPath(env);
  const marker: CutoverMarker = { cutOverAt: now().toISOString(), seq: head.seq, hash: head.hash };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
  return marker;
}

/**
 * Throws AuditCutOverRefused when the audit log has moved to the data layer and this start asks for the SQLite store. A start with PP_AUDIT_STORE=data
 * is never refused here (enableAuditStore checks its own preconditions). `probe` reads the head of the data-layer database (default: none, marker only).
 */
export async function assertAuditNotCutOver(o: { env?: Env; mode: "sqlite" | "data"; legacyHead?: () => Promise<Head>; probe?: () => Promise<Head | null> }): Promise<void> {
  if (o.mode === "data") return;
  const env = o.env ?? process.env;
  const marker = readCutoverMarker(env);
  const how = "Set PP_AUDIT_STORE=data (and the PP_DB_AUDIT_URL variables) to continue on the new store. If this is a deliberate rollback, restore the SQLite audit log from a backup taken before the cutover, accept that entries written since then are lost from it, and only then remove";
  if (marker) throw new AuditCutOverRefused(`the audit log was moved to the data layer at ${marker.cutOverAt} (entry ${marker.seq}) and PP_AUDIT_STORE is not "data". Starting now would write into the frozen SQLite file and fork the chain. ${how} ${cutoverMarkerPath(env)}`);
  if (!o.probe) return;
  const remote = await o.probe().catch(() => undefined); // an unreachable database does not block a start; the marker is the main signal
  if (!remote || remote.seq === 0) return;
  const frozen = o.legacyHead ? await o.legacyHead() : { seq: 0, hash: AUDIT_GENESIS };
  if (remote.seq > frozen.seq) throw new AuditCutOverRefused(`the data-layer audit database holds ${remote.seq} entries and the SQLite audit store ${frozen.seq}, so the log has moved and PP_AUDIT_STORE is not "data". Starting now would fork the chain. ${how} nothing: first find out why the setting was dropped`);
}

/** Reads the head row of an audit database for `assertAuditNotCutOver`'s probe. Read-only. */
export async function probeAuditHead(db: Db): Promise<Head | null> {
  const r = await db.get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_head WHERE id = 1");
  return r ? { seq: Number(r.seq), hash: r.hash } : null;
}
