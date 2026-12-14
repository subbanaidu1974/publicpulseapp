/**
 * Which object store this process uses (S-258). MEDIA_OBJECT_STORE picks it: `local` (default, a folder; development and tests) or `s3` (any
 * S3-compatible bucket, s3Store.ts). A store installed with setObjectStore() wins (tests, the simulator).
 */
import path from "node:path";
import { getKeys } from "../civic/core";
import { LocalObjectStore, type ObjectStore } from "./objectStore";
import { S3ObjectStore, s3ConfigFromEnv } from "./s3Store";

export const storeDir = (): string => path.resolve(process.env.MEDIA_STORE_DIR || path.join("data", "media-store"));
const choice = (): string => (process.env.MEDIA_OBJECT_STORE ?? "").trim() || "local";
const UNKNOWN = "MEDIA_OBJECT_STORE must be local or s3";

let configured: ObjectStore | null = null;

/** Why the configured store cannot be used; empty when it can. */
export function storeConfigProblems(production: boolean): string[] {
  if (configured || choice() === "local") return [];
  if (choice() !== "s3") return [UNKNOWN];
  const r = s3ConfigFromEnv();
  if (!r.config) return r.problems;
  return production && !r.config.endpoint.startsWith("https://") ? ["MEDIA_S3_ENDPOINT must use https in production"] : [];
}

export function objectStore(): ObjectStore {
  if (configured) return configured;
  if (choice() === "local") return new LocalObjectStore(storeDir(), getKeys().hmac("media-url", "v1"));
  // A mistyped or half-configured choice never falls back to the local folder: files would go to the wrong place.
  const r = choice() === "s3" ? s3ConfigFromEnv() : { config: null, problems: [UNKNOWN] };
  if (!r.config) throw new Error("object store is not configured: " + r.problems.join("; "));
  return new S3ObjectStore(r.config);
}
/** Which kind of store is in use, without touching any key (it is asked at startup, before keys are ready). */
export const storeKind = (): ObjectStore["kind"] => configured?.kind ?? (choice() === "local" ? "local" : "s3");
/** Install another adapter, or null to go back to the environment's choice. */
export function setObjectStore(s: ObjectStore | null): void { configured = s; }
