/**
 * Read-only history API over the history store (server/history/store.ts), mounted under /api/v1 by server/api.ts.
 *   GET /history/datasets                                   latest revision per dataset
 *   GET /history/revisions?dataset=&limit=                  append-only revision log (checksum, rows, source, licence, asOf, diff)
 *   GET /history/elections?state=&type=                     elections held, with the boundary version in force
 *   GET /history/constituency/:state/:acNo?type=            results across elections for one seat, with boundary version
 *   GET /history/office-holders?asOf=YYYY-MM-DD&state=&role=  who held which office on a date
 *   GET /history/party/:id/seats-over-time?state=&type=     seats won per election for a party code (chronological, unranked)
 * Neutral by design: chronological or numeric order only, no rankings, scores or labels. The store is optional: when it has not been built
 * (npm run history:build) every route answers 503 history_unavailable. A SQLite file is opened read-only per request; with HISTORY_DB_URL
 * one small MySQL pool is shared.
 */
import fs from "node:fs";
import { Router } from "express";
import type { Response } from "express";
import { isElectionType, isStateCode } from "../../src/lib/states";
import type { Db } from "../data";
import { asyncRoute } from "../data/http";
import { HistoryStore } from "../data/repos/history";
import { defaultHistoryDb, historyBuiltOn, historyDbUrl, historyMysql, openHistoryDb } from "./store";

const bad = (res: Response, status: number, error: string, code: string) => { res.status(status).json({ error, code }); };
const qs = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const parseJson = (s: unknown): unknown => { try { return JSON.parse(String(s)); } catch { return []; } };
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const CACHE = "public, max-age=300";

type Rec = Record<string, unknown>;

export function createHistoryRouter(opts: { dbPath?: string; db?: Db } = {}): Router {
  const router = Router();
  const file = () => opts.dbPath ?? defaultHistoryDb();
  /** The shared database when one is configured, else null (a SQLite file is used). */
  const shared = (): Db | null => { if (opts.db) return opts.db; const url = opts.dbPath ? null : historyDbUrl(); return url ? historyMysql(url) : null; };

  // Gate only this router's own paths: /history/:state (analytics) must keep working without the database.
  router.use(["/history/datasets", "/history/revisions", "/history/elections", "/history/constituency", "/history/office-holders", "/history/party"], (_req, res, next) => {
    const db = shared();
    const built = db ? historyBuiltOn(db).catch(() => false) : Promise.resolve(fs.existsSync(file()));
    built.then((ok) => (ok ? next() : bad(res, 503, "History store not built (run npm run history:build)", "history_unavailable"))).catch(next);
  });

  /** Runs fn against the store; storage errors become a JSON 500 via the shared error handler. */
  async function withStore<T>(fn: (store: HistoryStore) => Promise<T>): Promise<T> {
    const db = shared();
    if (db) return fn(new HistoryStore(db));
    const own = await openHistoryDb(file(), { readOnly: true });
    try { return await fn(new HistoryStore(own)); } finally { await own.close(); }
  }
  const meta = async (store: HistoryStore) => ({ projectedAt: (await store.meta("projected_at")) ?? null });
  const revOut = (r: Rec) => ({
    id: r.id, dataset: r.dataset, path: r.path, sha256: r.sha256, bytes: r.bytes, rows: r.row_count, source: r.source, licence: r.licence,
    provenance: r.provenance, asOf: r.as_of, trigger: r.trigger, createdAt: r.created_at, previousRevisionId: r.previous_revision_id, diff: parseJson(r.diff_summary),
  });

  router.get("/history/datasets", asyncRoute(async (_req, res) => {
    const out = await withStore(async (s) => (await s.latestPerDataset()).map(revOut));
    res.set("Cache-Control", CACHE).json({ datasets: out });
  }));

  router.get("/history/revisions", asyncRoute(async (req, res) => {
    const dataset = qs(req.query.dataset);
    if (dataset !== undefined && !/^[A-Za-z0-9._-]{1,80}$/.test(dataset)) return bad(res, 400, "Invalid dataset key", "bad_dataset");
    const lim = qs(req.query.limit);
    if (lim !== undefined && !/^\d{1,3}$/.test(lim)) return bad(res, 400, "limit must be 1-200", "bad_limit");
    const limit = Math.min(200, Math.max(1, lim ? Number(lim) : 50));
    const rows = await withStore((s) => s.revisions(dataset ?? null, limit));
    res.set("Cache-Control", CACHE).json({ dataset: dataset ?? null, revisions: rows.map(revOut) });
  }));

  router.get("/history/elections", asyncRoute(async (req, res) => {
    const state = qs(req.query.state), type = qs(req.query.type);
    if (state !== undefined && !isStateCode(state)) return bad(res, 400, "Unknown state", "bad_state");
    if (type !== undefined && !isElectionType(type)) return bad(res, 400, "Unknown election type", "bad_type");
    const out = await withStore((s) => s.elections(state ?? null, type ?? null));
    res.set("Cache-Control", CACHE).json({ elections: out });
  }));

  router.get("/history/constituency/:state/:acNo", asyncRoute(async (req, res) => {
    const state = req.params.state.toUpperCase();
    if (!isStateCode(state)) return bad(res, 400, "Unknown state", "bad_state");
    if (!/^\d{1,3}$/.test(req.params.acNo) || Number(req.params.acNo) < 1) return bad(res, 400, "acNo must be a positive integer", "bad_ac_no");
    const acNo = Number(req.params.acNo);
    const type = qs(req.query.type) ?? "assembly";
    if (!isElectionType(type)) return bad(res, 400, "Unknown election type", "bad_type");
    const body = await withStore(async (s) => {
      const cons = await s.seatNames(state, type, acNo);
      if (!cons.length) return null;
      const elections = [];
      for (const e of await s.electionsOf(state, type)) {
        const results = (await s.seatResults(e.id, acNo)).map((r) => ({ ...r, isNota: !!r.isNota }));
        if (results.length) elections.push({ ...e, results });
      }
      return { state, type, acNo, boundaryVersions: cons, elections, ...(await meta(s)) };
    });
    if (!body) return bad(res, 404, "No history for that constituency", "not_found");
    res.set("Cache-Control", CACHE).json(body);
  }));

  router.get("/history/office-holders", asyncRoute(async (req, res) => {
    const asOf = qs(req.query.asOf) ?? new Date().toISOString().slice(0, 10);
    if (!isDate(asOf)) return bad(res, 400, "asOf must be a valid YYYY-MM-DD date", "bad_date");
    const state = qs(req.query.state), role = qs(req.query.role);
    if (state !== undefined && !isStateCode(state)) return bad(res, 400, "Unknown state", "bad_state");
    if (role !== undefined && role.length > 80) return bad(res, 400, "role too long", "bad_role");
    const rows = await withStore((s) => s.holdersOn(asOf, state ?? null, role ?? null));
    res.set("Cache-Control", CACHE).json({
      asOf, holders: rows.map((r) => ({ slot: r.slot_id, state: r.state, role: r.role, person: r.person, party: r.party, constituency: r.constituency, start: r.start_date, end: r.end_date, confidence: r.confidence, sources: parseJson(r.sources) })),
      note: "Intervals come from cited records; an open end means the holder was current when last read, not that the term is known to continue.",
    });
  }));

  router.get("/history/party/:id/seats-over-time", asyncRoute(async (req, res) => {
    const id = req.params.id.toUpperCase();
    if (!/^[A-Z0-9_.&() -]{1,40}$/.test(id)) return bad(res, 400, "Invalid party id", "bad_party");
    const state = qs(req.query.state), type = qs(req.query.type);
    if (state !== undefined && !isStateCode(state)) return bad(res, 400, "Unknown state", "bad_state");
    if (type !== undefined && !isElectionType(type)) return bad(res, 400, "Unknown election type", "bad_type");
    const body = await withStore(async (s) => ({ party: (await s.party(id)) ?? { code: id }, points: await s.seatsOverTime(id, state ?? null, type ?? null), ...(await meta(s)) }));
    if (!body.points.length) return bad(res, 404, "No results recorded for that party code", "not_found");
    res.set("Cache-Control", CACHE).json(body);
  }));

  return router;
}
