import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { issuesDb } from "../../server/civic/core/asyncBridge";
import { createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import "../../server/civic/issues/service"; // registers which pseudonyms a person has, as in the running app
import { migrate, resetDbForTests } from "../../server/civic/core";
import { createEciRouter, loadedContests } from "../../server/civic/eci";

/** Election commission officer board (@E2E-279): four work streams, requirements, budget, schedule and the loaded-history report. */
let server: Server; let base = ""; let who: string | null = "eci-1";
beforeAll(async () => {
  const app = express();
  // stand-in for requireRole("eci_liaison","admin"): no person means 401, a person other than eci-1 means 403
  app.use("/eci", createEciRouter((req, res, next) => {
    if (!who) { res.status(401).json({ error: "sign in" }); return; }
    if (who === "someone") { res.status(403).json({ error: "forbidden" }); return; }
    (req as unknown as { person: { id: string } }).person = { id: who }; next();
  }));
  server = app.listen(0); await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/eci`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); who = "eci-1"; });

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};

describe("election commission officer board", () => {
  it("is closed to people without the role", async () => {
    who = null; expect((await call("GET", "/overview")).status).toBe(401);
    who = "someone"; expect((await call("GET", "/overview")).status).toBe(403);
    expect((await call("POST", "/budget", { scope: "central", label: "x", planned_inr: 1 })).status).toBe(403);
  });

  it("starts with four empty streams and no invented figures", async () => {
    const o = (await call("GET", "/overview")).body;
    expect(o.streams.map((s: any) => s.id)).toEqual(["central", "state", "budget", "schedule"]);
    expect(o.streams.every((s: any) => s.status === "not_started" && s.progress === 0 && s.owner === null)).toBe(true);
    expect(o.budget).toEqual({ planned_inr: 0, spent_inr: 0, lines: 0 });
    expect(o.next_dates).toEqual([]);
  });

  it("the officer watches a stream: owner, status, progress and a log; bad values are refused", async () => {
    const r = await call("PATCH", "/streams/state", { owner: "Claude session A", status: "in_progress", progress: 40, note: "AP and TG requirement lists drafted" });
    expect(r.body).toMatchObject({ id: "state", owner: "Claude session A", status: "in_progress", progress: 40 });
    const log = (await call("GET", "/streams/state/log")).body.items;
    expect(log).toHaveLength(1); expect(log[0].note).toMatch(/drafted/); expect(log[0].actor_id).not.toMatch(/eci-1/);
    expect((await call("PATCH", "/streams/state", { progress: 120 })).status).toBe(400);
    expect((await call("PATCH", "/streams/state", { status: "flying" })).status).toBe(400);
    expect((await call("PATCH", "/streams/state", {})).status).toBe(400);
    expect((await call("PATCH", "/streams/nope", { progress: 1 })).status).toBe(404);
  });

  it("@E2E-279 deleting the officer's account unlinks them from the stream log and keeps the note", async () => {
    const p = await createPersonAsync({ phone: "9876500279", pin: "4821", label: "eci", consentVersion: "v1" });
    who = p.id;
    expect((await call("PATCH", "/streams/state", { note: "dates checked" })).status).toBe(200);
    await deleteAccountAsync(p.id);
    const log = await issuesDb().all<{ actor_id: string; note: string }>("SELECT actor_id, note FROM eci_stream_log");
    expect(log).toEqual([{ actor_id: "erased", note: "dates checked" }]);
  });

  it("requirements are central or for one state, and move through their statuses; counts reach the stream", async () => {
    expect((await call("POST", "/requirements", { scope: "state", title: "Voter facilitation plan" })).status).toBe(400); // state missing
    expect((await call("POST", "/requirements", { scope: "state", state: "KA", title: "Voter facilitation plan" })).status).toBe(400);
    const a = await call("POST", "/requirements", { scope: "central", title: "Model code of conduct notice" });
    const b = await call("POST", "/requirements", { scope: "state", state: "ap", title: "Polling station accessibility", detail: "ramps" });
    expect(a.status).toBe(201);
    await call("PATCH", `/requirements/${a.body.id}`, { status: "done" });
    expect((await call("PATCH", `/requirements/${b.body.id}`, { status: "later" })).status).toBe(400);
    expect((await call("PATCH", "/requirements/missing", { status: "done" })).status).toBe(404);
    const items = (await call("GET", "/requirements?scope=state")).body.items;
    expect(items).toHaveLength(1); expect(items[0]).toMatchObject({ state: "AP", stream_id: "state", status: "open" });
    const s = (await call("GET", "/overview")).body.streams;
    expect(s.find((x: any) => x.id === "central")).toMatchObject({ requirements_done: 1, requirements_open: 0 });
    expect(s.find((x: any) => x.id === "state")).toMatchObject({ requirements_done: 0, requirements_open: 1 });
  });

  it("budget lines total up; spending cannot pass the plan and rupees are whole numbers", async () => {
    const l = await call("POST", "/budget", { scope: "state", state: "TG", label: "Training of polling staff", planned_inr: 5_000_000 });
    await call("POST", "/budget", { scope: "central", label: "Printing", planned_inr: 100 });
    expect((await call("POST", "/budget", { scope: "central", label: "Bad", planned_inr: 1.5 })).status).toBe(400);
    expect((await call("POST", "/budget", { scope: "central", label: "Bad", planned_inr: -1 })).status).toBe(400);
    expect((await call("PATCH", `/budget/${l.body.id}`, { spent_inr: 6_000_000 })).status).toBe(409);
    expect((await call("PATCH", `/budget/${l.body.id}`, { spent_inr: 1_250_000 })).body).toMatchObject({ spent_inr: 1_250_000 });
    expect((await call("GET", "/overview")).body.budget).toEqual({ planned_inr: 5_000_100, spent_inr: 1_250_000, lines: 2 });
  });

  it("a poll date stays proposed until it has a source link; dates are checked", async () => {
    expect((await call("POST", "/schedule", { state: "AP", election: "Assembly", phase: "Polling", on_date: "31-12-2099" })).status).toBe(400);
    expect((await call("POST", "/schedule", { state: "AP", election: "Assembly", phase: "Polling", on_date: "2099-02-30" })).status).toBe(400);
    expect((await call("POST", "/schedule", { state: "AP", election: "Assembly", phase: "Polling", on_date: "2099-13-01" })).status).toBe(400);
    expect((await call("POST", "/schedule", { state: "AP", election: "Assembly", phase: "Polling", on_date: "2099-02-01", source_url: "http://x" })).status).toBe(400);
    const p = await call("POST", "/schedule", { state: "AP", election: "Assembly", phase: "Polling", on_date: "2099-02-01" });
    expect(p.body.status).toBe("proposed");
    expect((await call("PATCH", `/schedule/${p.body.id}`, { status: "announced" })).status).toBe(409);
    const q = await call("POST", "/schedule", { state: "TG", election: "Assembly", phase: "Counting", on_date: "2099-02-05", source_url: "https://example.invalid/notice" });
    expect((await call("PATCH", `/schedule/${q.body.id}`, { status: "announced" })).body.status).toBe("announced");
    const o = (await call("GET", "/overview")).body;
    expect(o.next_dates.map((d: any) => d.on_date)).toEqual(["2099-02-01", "2099-02-05"]);
  });

  it("history lists the last four loaded elections per state and says ward level is not loaded", async () => {
    const h = (await call("GET", "/history")).body;
    for (const st of ["AP", "TG"]) {
      const mine = h.contests.filter((c: any) => c.state === st);
      expect(mine).toHaveLength(4);
      expect(mine.map((c: any) => c.year)).toEqual([...mine.map((c: any) => c.year)].sort((a: number, b: number) => b - a));
      expect(mine.every((c: any) => c.seats > 0 && c.topParties.length > 0)).toBe(true);
    }
    expect(h.ward_level.loaded).toBe(false);
    expect(h.ward_level.reason).toMatch(/State Election Commissions/);
    expect(JSON.stringify(h)).not.toMatch(/candidate"|"epic|voter_id/i);
    expect(loadedContests("does-not-exist.json")).toEqual([]);
  });
});
