/**
 * S-212: nothing is read into the dataset unless the owner has approved that exact URL or that exact file (by SHA-256), with its licence, terms and who approved it.
 * The committed list at data/reference/panchayat/approved-sources.json is empty until the owner adds an entry (S-204).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PanchayatSource } from "../../src/lib/panchayat";
import { isStateCode } from "../../src/lib/states";
import type { StateCode } from "../../src/lib/states";

export interface Approval {
  id: string; state: StateCode;
  /** The URL approved for fetching, or where an owner-supplied file came from. */
  url?: string;
  /** SHA-256 (hex) of the approved file's bytes. */
  sha256?: string;
  publisher: string;
  /** Key in data/reference/licences.json. */
  licenceKey: string;
  licence: string; terms: string; quality: "commission" | "secondary";
  approvedBy: string; approvedOn: string;
  /** For a file the owner supplied: the day it was obtained (YYYY-MM-DD). A fetch records the day it ran. */
  retrieved?: string;
  /** Test data only: the output is marked as a sample and can never be written under data/. */
  fixture?: boolean;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const SHA = /^[0-9a-f]{64}$/;

export function validateApproval(a: Partial<Approval>): string[] {
  const p: string[] = [];
  const at = `approval ${a.id ?? "?"}`;
  for (const k of ["id", "publisher", "licenceKey", "licence", "terms", "approvedBy"] as const) if (typeof a[k] !== "string" || !a[k]!.trim()) p.push(`${at}: ${k} is required`);
  if (!a.state || !isStateCode(a.state)) p.push(`${at}: state must be AP or TG`);
  if (a.quality !== "commission" && a.quality !== "secondary") p.push(`${at}: quality must be commission or secondary`);
  if (!ISO.test(a.approvedOn ?? "")) p.push(`${at}: approvedOn must be YYYY-MM-DD`);
  if (a.retrieved !== undefined && !ISO.test(a.retrieved)) p.push(`${at}: retrieved must be YYYY-MM-DD`);
  if (!a.url && !a.sha256) p.push(`${at}: needs the approved url or the file's sha256`);
  if (a.sha256 !== undefined && !SHA.test(a.sha256)) p.push(`${at}: sha256 must be 64 lower-case hex characters`);
  return p;
}

export function loadApprovals(path: string): Approval[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { schema?: number; approvals?: Partial<Approval>[] };
  if (raw.schema !== 1 || !Array.isArray(raw.approvals)) throw new Error(`${path}: expected { "schema": 1, "approvals": [] }`);
  const problems = raw.approvals.flatMap(validateApproval);
  if (problems.length) throw new Error(`${path}: ${problems.join("; ")}`);
  return raw.approvals as Approval[];
}

export const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** The approval for a local file: matched by the hash of its bytes only (a file name proves nothing). */
export const approvalForFile = (list: Approval[], state: StateCode, hash: string): Approval | null => list.find((a) => a.state === state && a.sha256 === hash) ?? null;
/** The approval for a fetch: the URL must match exactly. */
export const approvalForUrl = (list: Approval[], state: StateCode, url: string): Approval | null => list.find((a) => a.state === state && a.url === url) ?? null;

export const sourceFrom = (a: Approval, retrieved: string): PanchayatSource => ({
  publisher: a.publisher, url: a.url ?? `urn:sha256:${a.sha256}`, licence: a.licence, licenceKey: a.licenceKey, terms: a.terms, retrieved, quality: a.quality,
});
