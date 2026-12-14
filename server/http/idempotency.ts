/**
 * Idempotency-Key for writes a client may safely retry (S-265).
 *
 *   no header                      the route behaves as it always did
 *   header, same person and route  the first request runs; a repeat with the same body gets the saved answer (header Idempotency-Replayed: true)
 *   same key, different body       422 idempotency_key_reused
 *   first request still running    409 idempotency_in_progress (Retry-After)
 *
 * Saved: JSON answers of 2xx and of 4xx that would be the same next time. Not saved (the key is given up, so a retry runs again): 408, 425,
 * 429, 5xx and answers that are not JSON. Kept 24 hours, then deleted by the job `purgeIdempotency`.
 *
 * Privacy: the row key is a keyed hash of (person, method, path, key), the body is kept only as a keyed hash, the saved answer is encrypted
 * with the civic key provider, and the table holds no person id. A request with no signed-in person passes straight through. Do NOT mount this
 * on anonymous survey or broadcast answers: a person-scoped record would tie a person to an answer that is built to have no person.
 *
 * Limit: the record is written beside the route's own write, not in one transaction with it. If the process stops between the two, the key is
 * taken over after STALE_MS and the request runs again, so a route using this must still refuse a true duplicate by itself where that matters.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Request, RequestHandler, Response } from "express";
import { MysqlDb, parseMysqlUrl, SqliteDb, type Db } from "../data";
import { IdempotencyStore } from "../data/repos/idempotency";
import { observeDb } from "../data/observe";
import { getKeys } from "../civic/core";
import { baseDbPath } from "../civic/core/stores";
import { mysqlCa } from "../shared/db";
import { registerJob } from "../civic/jobs";
import { sendError } from "./errors";

export const KEEP_MS = 24 * 3_600_000;
export const STALE_MS = 60_000;
const PURPOSE = "api-idem";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_SAVED = new Set([408, 425, 429]);

/** CIVIC_IDEMPOTENCY_DB, else a file beside the civic stores derived from CIVIC_DB the way theirs are (":memory:" under vitest). */
export function idempotencyDbFile(): string {
  const own = process.env.CIVIC_IDEMPOTENCY_DB;
  if (own) return own;
  const base = baseDbPath();
  if (base === ":memory:") return base;
  if (/[\\/]$/.test(base) || (fs.existsSync(base) && fs.statSync(base).isDirectory())) return path.join(base, "idempotency.db");
  const ext = path.extname(base);
  return `${ext ? base.slice(0, -ext.length) : base}.idempotency.db`;
}

let opened: { key: string; db: Db; store: Promise<IdempotencyStore> } | null = null;
/** CIVIC_IDEMPOTENCY_DB_URL (MySQL, needed when several servers run: a retry may reach another one), else the SQLite file above. */
export function idempotencyStore(): Promise<IdempotencyStore> {
  const url = process.env.CIVIC_IDEMPOTENCY_DB_URL;
  const key = url || idempotencyDbFile();
  if (opened?.key === key) return opened.store;
  let db: Db;
  if (url) db = new MysqlDb({ ...parseMysqlUrl(url), ...mysqlCa(), poolSize: 4 });
  else {
    if (key !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(key)), { recursive: true });
    db = SqliteDb.open(key);
  }
  // migrate on the plain handle (the runner needs the engine's own class for its lock), then time the statements
  const ready = url ? IdempotencyStore.ensureSchema(db) : IdempotencyStore.migrated(db).then(() => undefined);
  const store = ready.then(() => new IdempotencyStore(observeDb(db, { store: "idempotency" })));
  const mine = { key, db, store };
  opened = mine;
  store.catch(() => { if (opened === mine) { opened = null; void db.close().catch(() => undefined); } }); // a failed start is tried again next time
  return store;
}
export async function closeIdempotencyStore(): Promise<void> {
  const o = opened;
  opened = null;
  if (o) { await o.store.catch(() => undefined); await o.db.close().catch(() => undefined); }
}

export const purgeIdempotency = async (now: Date = new Date()): Promise<{ purged: number }> => ({ purged: await (await idempotencyStore()).purge(now.toISOString()) });
registerJob({ name: "purgeIdempotency", intervalMs: 3_600_000, run: (now) => purgeIdempotency(now) });

/** The same JSON whatever order the client wrote the keys in. */
export function canonical(v: unknown): string {
  if (Buffer.isBuffer(v)) return JSON.stringify({ bytes: v.toString("base64") });
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

export interface IdempotencyOptions { store?: () => Promise<IdempotencyStore>; now?: () => number; staleMs?: number }

/** Mount AFTER the authentication guard and after the body has been parsed: `route.post("/x", requireAuth, idempotent(), handler)`. */
export function idempotent(o: IdempotencyOptions = {}): RequestHandler {
  const storeOf = o.store ?? idempotencyStore, clock = o.now ?? Date.now, staleMs = o.staleMs ?? STALE_MS;
  return (req, res, next) => {
    const key = req.get("Idempotency-Key");
    if (key === undefined) return next();
    if (!UUID.test(key)) return sendError(res, 400, "bad_idempotency_key", "Idempotency-Key must be a UUID");
    const person = req.person?.id;
    if (!person) return next();
    begin(req, res, person, key.toLowerCase()).then((run) => { if (run) next(); }, (e) => {
      console.error("idempotency record unavailable", e);
      if (!res.headersSent) sendError(res, 503, "idempotency_unavailable", "the repeat-protection record is not available: try again, or send without Idempotency-Key");
    });
  };

  /** True when the route should run; false when this function already answered. */
  async function begin(req: Request, res: Response, person: string, key: string): Promise<boolean> {
    const store = await storeOf();
    const k = getKeys().hmac(PURPOSE, canonical(["row", person, req.method, req.baseUrl + req.path, key]));
    const bodyHash = getKeys().hmac(PURPOSE, canonical(["body", req.query, req.body ?? null]));
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = clock(), claim = crypto.randomUUID();
      if (await store.claim({ k, claim, body_hash: bodyHash, created_at: new Date(now).toISOString(), expires_at: new Date(now + KEEP_MS).toISOString() })) {
        capture(res, store, k, claim);
        return true;
      }
      const row = await store.find(k);
      if (!row) continue; // given up between the two statements
      if (row.expires_at <= new Date(now).toISOString() || (row.status === null && row.created_at <= new Date(now - staleMs).toISOString())) { await store.release(k, row.claim); continue; }
      if (row.body_hash !== bodyHash) { sendError(res, 422, "idempotency_key_reused", "this Idempotency-Key was used for a different request"); return false; }
      if (row.status === null) break;
      res.set("Idempotency-Replayed", "true");
      res.status(row.status).json(JSON.parse(getKeys().decrypt(PURPOSE, row.response!)));
      return false;
    }
    res.set("Retry-After", "1");
    sendError(res, 409, "idempotency_in_progress", "the first request with this Idempotency-Key has not finished");
    return false;
  }

  /** Saves a JSON answer before it is sent, so a client that saw it can repeat the request and get it again. */
  function capture(res: Response, store: IdempotencyStore, k: string, claim: string): void {
    let settled = false;
    const failed = (e: unknown) => console.error("idempotency record not written", e);
    const send = res.json.bind(res);
    res.json = ((body: unknown) => {
      res.json = send;
      const status = res.statusCode;
      settled = true;
      const keep = status >= 200 && status < 500 && !NOT_SAVED.has(status);
      const write = async () => { if (keep) await store.complete(k, claim, status, getKeys().encrypt(PURPOSE, JSON.stringify(body ?? null))); else await store.release(k, claim); };
      write().catch(async (e) => { failed(e); await store.release(k, claim).catch(failed); }).then(() => { send(body); }).catch(failed);
      return res;
    }) as Response["json"];
    // An answer that did not go through res.json (an empty body, the framework's own error page) is not saved. A connection that merely
    // closes is left alone: the route may still be running, and its answer is saved when it comes.
    res.once("finish", () => { if (!settled) store.release(k, claim).catch(failed); });
  }
}
