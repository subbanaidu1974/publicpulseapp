/**
 * Election commission officer board, mounted at /api/v1/civic/eci. For holders of the eci_liaison role (and admins).
 *
 * The officer manages four work streams (central requirements, state requirements, budget, scheduling). Each stream has an owner (a person or a
 * Claude session), a status, a progress figure and a log, and the officer watches them here. The board holds only what the officer types in:
 * no requirement, budget figure or date is invented, and a schedule date stays "proposed" until the officer marks it "announced" with a source link.
 * GET /history reports which past elections are loaded (from the committed results file) and says plainly that ward-level results are not.
 *
 *  GET   /overview                       streams with requirement counts, budget totals, next dates
 *  PATCH /streams/:id                    {owner?, status?, progress?, note?}   (note goes to the stream log)
 *  GET   /streams/:id/log                newest first
 *  GET|POST /requirements, PATCH /requirements/:id {status}
 *  GET|POST /budget, PATCH /budget/:id {spent_inr}
 *  GET|POST /schedule, PATCH /schedule/:id {status}
 *  GET   /history                        last four elections per state that are loaded, and the ward-level gap
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import { auditAsync, registerMigration, registerStoreErasureHookAsync, requireRole } from "../core";
import { issuesDb } from "../core/asyncBridge";
import { actorPseudonym } from "../core/pseudonyms";
import { EciBoard, REQ_STATUSES, STREAM_IDS, STREAM_STATUSES, type StreamId } from "../../data/repos/eciBoard";

registerMigration("issues_eci_001_board", `
CREATE TABLE IF NOT EXISTS eci_stream (id TEXT PRIMARY KEY, title_en TEXT NOT NULL, owner TEXT, status TEXT NOT NULL DEFAULT 'not_started', progress INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eci_stream_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL, at TEXT NOT NULL, actor_id TEXT NOT NULL, note TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS eci_stream_log_stream ON eci_stream_log(stream_id, seq);
CREATE TABLE IF NOT EXISTS eci_requirement (id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT, title TEXT NOT NULL, detail TEXT, status TEXT NOT NULL DEFAULT 'open', stream_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eci_budget_line (id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT, label TEXT NOT NULL, planned_inr INTEGER NOT NULL, spent_inr INTEGER NOT NULL DEFAULT 0, note TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eci_schedule_item (id TEXT PRIMARY KEY, state TEXT NOT NULL, election TEXT NOT NULL, phase TEXT NOT NULL, on_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed', source_url TEXT, created_at TEXT NOT NULL);
`, "issues");

// Account erasure: the board's log keeps who wrote a note only as a keyed pseudonym; that link goes, the note stays.
registerStoreErasureHookAsync("issues", "issues.eci_log", (subjects, db) => new EciBoard(db).eraseActors(subjects));

const board = () => new EciBoard(issuesDb());
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const STATES = ["AP", "TG"];
const nowIso = () => new Date().toISOString();
/** A calendar date that exists (2099-02-30 and 2099-13-01 do not). */
const realDate = (s: string): boolean => { const d = new Date(s + "T00:00:00Z"); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };

class Refuse extends Error { constructor(public status: number, message: string) { super(message); } }

/** Past elections that the committed results file carries, newest first, four per state. Counts only; nothing at voter level. */
export interface Contest { state: string; type: string; year: number; label: string; seats: number; candidates: number; avgTurnoutPct: number | null; topParties: { party: string; seats: number }[] }
let histCache: { mtime: number; contests: Contest[] } | null = null;
export function loadedContests(file = path.join(process.cwd(), "data/generated/elections.json")): Contest[] {
  let st: fs.Stats; try { st = fs.statSync(file); } catch { return []; }
  if (histCache && histCache.mtime === st.mtimeMs) return histCache.contests;
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { results?: { state: string; year: number; type: string; acNo: number; party: string; position: number; turnoutPct?: number | null }[] };
  const groups = new Map<string, NonNullable<typeof raw.results>>();
  for (const r of raw.results ?? []) { const k = `${r.state}|${r.type}|${r.year}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(r); }
  const contests: Contest[] = [];
  for (const [k, rows] of groups) {
    const [state, type, year] = k.split("|");
    const winners = rows.filter((r) => r.position === 1);
    const tally = new Map<string, number>(); for (const w of winners) tally.set(w.party, (tally.get(w.party) ?? 0) + 1);
    const t = winners.map((w) => w.turnoutPct).filter((x): x is number => typeof x === "number");
    contests.push({
      state, type, year: Number(year), label: `${state} ${type === "ls" ? "Lok Sabha" : "Assembly"} ${year}`, seats: new Set(winners.map((w) => w.acNo)).size, candidates: rows.length,
      avgTurnoutPct: t.length ? Math.round((t.reduce((a, b) => a + b, 0) / t.length) * 100) / 100 : null,
      topParties: [...tally].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([party, seats]) => ({ party, seats })),
    });
  }
  const out = STATES.flatMap((s) => contests.filter((c) => c.state === s).sort((a, b) => b.year - a.year || a.type.localeCompare(b.type)).slice(0, 4));
  histCache = { mtime: st.mtimeMs, contests: out };
  return out;
}

export function createEciRouter(gate: (req: Request, res: Response, next: NextFunction) => void = requireRole("eci_liaison", "admin")): Router {
  const r = Router();
  r.use(express.json({ limit: "32kb" }));
  r.use(gate);
  const actor = (req: Request) => actorPseudonym(req.person!.id);
  const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).then((out) => { if (out !== undefined && !res.headersSent) res.json(out); }, (e) => { if (e instanceof Refuse) res.status(e.status).json({ error: e.message }); else next(e); });
  };
  const needState = (v: unknown, scope: string): string | null => {
    if (scope === "central") return null;
    const s = str(v, 4).toUpperCase();
    if (!STATES.includes(s)) throw new Refuse(400, `state must be one of ${STATES.join(", ")}`);
    return s;
  };

  r.get("/overview", h(async () => {
    const b = board(); await b.ensureStreams(nowIso());
    const budget = await b.budget(), schedule = await b.schedule();
    const today = nowIso().slice(0, 10);
    return {
      streams: await b.streams(),
      budget: { planned_inr: budget.reduce((n, x) => n + x.planned_inr, 0), spent_inr: budget.reduce((n, x) => n + x.spent_inr, 0), lines: budget.length },
      next_dates: schedule.filter((s) => s.on_date >= today).slice(0, 3), counts: { schedule: schedule.length },
    };
  }));
  r.patch("/streams/:id", h(async (req) => {
    const id = req.params.id; if (!STREAM_IDS.includes(id as StreamId)) throw new Refuse(404, "unknown stream");
    const b = board(); await b.ensureStreams(nowIso());
    const patch: { owner?: string | null; status?: string; progress?: number } = {};
    if (req.body?.owner !== undefined) patch.owner = str(req.body.owner, 80) || null;
    if (req.body?.status !== undefined) { if (!(STREAM_STATUSES as readonly string[]).includes(req.body.status)) throw new Refuse(400, `status must be one of ${STREAM_STATUSES.join(", ")}`); patch.status = req.body.status; }
    if (req.body?.progress !== undefined) { const p = Number(req.body.progress); if (!Number.isInteger(p) || p < 0 || p > 100) throw new Refuse(400, "progress must be a whole number from 0 to 100"); patch.progress = p; }
    const note = str(req.body?.note, 500);
    if (!Object.keys(patch).length && !note) throw new Refuse(400, "nothing to change");
    const at = nowIso();
    await issuesDb().tx(async (tx) => {
      const t = new EciBoard(tx);
      if (Object.keys(patch).length) await t.updateStream(id, patch, at);
      if (note) await t.addLog(id, actor(req), note, at);
    }, { retries: 1 });
    await auditAsync(req.person!.id, "eci.stream_update", `eci:stream:${id}`, { ...patch, noted: !!note });
    return b.stream(id);
  }));
  r.get("/streams/:id/log", h(async (req) => { if (!STREAM_IDS.includes(req.params.id as StreamId)) throw new Refuse(404, "unknown stream"); return { items: await board().log(req.params.id) }; }));

  r.get("/requirements", h(async (req) => ({ items: await board().requirements(typeof req.query.scope === "string" ? req.query.scope : undefined) })));
  r.post("/requirements", h(async (req, res) => {
    const scope = str(req.body?.scope, 8); if (scope !== "central" && scope !== "state") throw new Refuse(400, "scope must be central or state");
    const state = needState(req.body?.state, scope);
    const title = str(req.body?.title, 200); if (title.length < 3) throw new Refuse(400, "title needs at least 3 characters");
    const id = crypto.randomUUID(), at = nowIso();
    await board().addRequirement({ id, scope, state, title, detail: str(req.body?.detail, 1000) || null, stream_id: scope, created_at: at });
    await auditAsync(req.person!.id, "eci.requirement_add", `eci:requirement:${id}`, { scope, state });
    res.status(201); return { id };
  }));
  r.patch("/requirements/:id", h(async (req) => {
    const status = str(req.body?.status, 16); if (!(REQ_STATUSES as readonly string[]).includes(status)) throw new Refuse(400, `status must be one of ${REQ_STATUSES.join(", ")}`);
    const b = board(); if (!(await b.requirement(req.params.id))) throw new Refuse(404, "requirement not found");
    await b.setRequirementStatus(req.params.id, status, nowIso());
    await auditAsync(req.person!.id, "eci.requirement_status", `eci:requirement:${req.params.id}`, { status });
    return { id: req.params.id, status };
  }));

  r.get("/budget", h(async () => ({ items: await board().budget() })));
  r.post("/budget", h(async (req, res) => {
    const scope = str(req.body?.scope, 8); if (scope !== "central" && scope !== "state") throw new Refuse(400, "scope must be central or state");
    const state = needState(req.body?.state, scope);
    const label = str(req.body?.label, 200); if (label.length < 3) throw new Refuse(400, "label needs at least 3 characters");
    const planned = Number(req.body?.planned_inr); if (!Number.isSafeInteger(planned) || planned < 0) throw new Refuse(400, "planned_inr must be a whole number of rupees, 0 or more");
    const id = crypto.randomUUID();
    await board().addBudget({ id, scope, state, label, planned_inr: planned, note: str(req.body?.note, 500) || null }, nowIso());
    await auditAsync(req.person!.id, "eci.budget_add", `eci:budget:${id}`, { scope, state, planned });
    res.status(201); return { id };
  }));
  r.patch("/budget/:id", h(async (req) => {
    const spent = Number(req.body?.spent_inr); if (!Number.isSafeInteger(spent) || spent < 0) throw new Refuse(400, "spent_inr must be a whole number of rupees, 0 or more");
    const line = (await board().budget()).find((x) => x.id === req.params.id); if (!line) throw new Refuse(404, "budget line not found");
    if (spent > line.planned_inr) throw new Refuse(409, "spent is more than planned: raise the plan first");
    await board().setSpent(req.params.id, spent, nowIso());
    await auditAsync(req.person!.id, "eci.budget_spent", `eci:budget:${req.params.id}`, { spent });
    return { id: req.params.id, spent_inr: spent };
  }));

  r.get("/schedule", h(async () => ({ items: await board().schedule() })));
  r.post("/schedule", h(async (req, res) => {
    const state = str(req.body?.state, 4).toUpperCase(); if (!STATES.includes(state)) throw new Refuse(400, `state must be one of ${STATES.join(", ")}`);
    const election = str(req.body?.election, 80), phase = str(req.body?.phase, 80); if (election.length < 3 || phase.length < 3) throw new Refuse(400, "election and phase are needed");
    const on = str(req.body?.on_date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || !realDate(on)) throw new Refuse(400, "on_date must be YYYY-MM-DD");
    const src = str(req.body?.source_url, 300); if (src && !/^https:\/\//.test(src)) throw new Refuse(400, "source_url must be an https address");
    const id = crypto.randomUUID();
    await board().addSchedule({ id, state, election, phase, on_date: on, source_url: src || null, created_at: nowIso() });
    await auditAsync(req.person!.id, "eci.schedule_add", `eci:schedule:${id}`, { state, on });
    res.status(201); return { id, status: "proposed" };
  }));
  r.patch("/schedule/:id", h(async (req) => {
    const status = str(req.body?.status, 12); if (status !== "proposed" && status !== "announced") throw new Refuse(400, "status must be proposed or announced");
    const item = (await board().schedule()).find((x) => x.id === req.params.id); if (!item) throw new Refuse(404, "schedule item not found");
    if (status === "announced" && !item.source_url) throw new Refuse(409, "a date can be marked announced only with a source link");
    await board().setScheduleStatus(req.params.id, status);
    await auditAsync(req.person!.id, "eci.schedule_status", `eci:schedule:${req.params.id}`, { status });
    return { id: req.params.id, status };
  }));

  r.get("/history", h(async () => ({
    contests: loadedContests(),
    note: "Counts from the committed results file (TCPD Lok Dhaba and ECI results). Constituency level only: no voter-level data.",
    ward_level: {
      loaded: false,
      reason: "Municipal ward results are published by the State Election Commissions, not the Election Commission of India. Nothing from them is loaded: each file needs the officer to approve its name, address and size before it is fetched, plus a terms check.",
      pending_approval: ["Andhra Pradesh State Election Commission: municipal and corporation ward results", "Telangana State Election Commission: GHMC and municipal ward results"],
    },
  })));
  return r;
}
export const eciRouter = createEciRouter();
