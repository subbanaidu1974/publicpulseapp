import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { addSource, mediaRouter, resolveReport } from "../../server/civic/mediahub";
import { closeIdempotencyStore, idempotencyStore } from "../../server/http/idempotency";
import { codeHeaders, mkPerson, withCode } from "./notify/helpers";
import { identityDb } from "../../server/civic/core/asyncBridge";

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use("/m", mediaRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await closeIdempotencyStore(); });
beforeEach(async () => { resetDbForTests(); migrate(); await closeIdempotencyStore(); });

async function call(method: string, p: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...codeHeaders(token), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : {}, replayed: r.headers.get("idempotency-replayed") };
}
const admin = async () => { const p = await mkPerson(); await grantRoleAsync("system", p.id, "admin"); return withCode(p); };
const when = (n: number) => new Date(Date.UTC(2026, 10, 26, 10, 0, n));
const source = (by: string, n: number, sameTime = false) => addSource(by, { kind: "news", name_en: "Outlet " + n, site_url: `https://o${n}.example.net/`, feed_url: `https://o${n}.example.net/feed.xml`, allow: "headline", state: "AP" }, when(sameTime ? 0 : n));
const liveChannel = (by: string, n: number) => addSource(by, { kind: "live", name_en: "Channel " + n, site_url: `https://c${n}.example.net/`, state: "AP" }, when(n));
const reportCount = async () => (await identityDb().get("SELECT COUNT(*) c FROM mhub_reports") as { c: number }).c;

/** Follows next_cursor to the end and returns every row, checking each page's size. */
async function walk(path_: string, field: string, token: string, limit: number): Promise<{ id: string }[]> {
  const out: { id: string }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const r = await call("GET", `${path_}?limit=${limit}${cursor ? "&cursor=" + cursor : ""}`, token);
    expect(r.status).toBe(200);
    expect(r.json[field].length).toBeLessThanOrEqual(limit);
    out.push(...r.json[field]);
    cursor = r.json.next_cursor;
    if (cursor === null) return out;
    expect(r.json[field]).toHaveLength(limit);
  }
  throw new Error("the paging never ended");
}

describe("media hub on the shared API helpers (S-265) @E2E-374", () => {
  it("errors say error, code, message and request_id, with the same status and code as before", async () => {
    const a = await admin();
    const r = await call("POST", "/m/admin/sources/nope/disable", a.token);
    expect(r.status).toBe(404);
    expect(Object.keys(r.json).sort()).toEqual(["code", "error", "message", "request_id"]);
    expect(r.json).toMatchObject({ error: "not_found", code: "not_found" });
  });

  it("the admin source list is unchanged without paging and pages in the same order with it, also when times are equal", async () => {
    const a = await admin();
    for (let n = 1; n <= 5; n++) await source(a.id, n);
    const old = await call("GET", "/m/admin/sources", a.token);
    expect(Object.keys(old.json).sort()).toEqual(["hosts", "min_shown", "sources"]);
    // the migrations load candidate sources that share one creation time: paging orders those by id, the unpaged list leaves their order to the engine
    type Row = { id: string; created_at: string };
    const ordered = (rows: Row[]) => [...rows].sort((x, y) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : x.id < y.id ? 1 : -1));
    expect(old.json.sources.length).toBeGreaterThan(5);
    expect(old.json.sources.map((s: Row) => s.created_at)).toEqual(ordered(old.json.sources).map((s) => s.created_at));
    for (const limit of [1, 3]) expect(await walk("/m/admin/sources", "sources", a.token, limit)).toEqual(ordered(old.json.sources));
    const one = await call("GET", "/m/admin/sources?limit=200", a.token);
    expect(one.json).toEqual({ ...old.json, sources: ordered(old.json.sources), next_cursor: null });
    for (let n = 6; n <= 12; n++) await source(a.id, n, true);
    const now = (await call("GET", "/m/admin/sources", a.token)).json.sources;
    expect(await walk("/m/admin/sources", "sources", a.token, 3)).toEqual(ordered(now));
    expect(now).toHaveLength(old.json.sources.length + 7);
  });

  it("the report list pages open reports first, and without paging answers as before", async () => {
    const a = await admin(), b = await admin();
    const ids: string[] = [];
    for (let n = 1; n <= 4; n++) ids.push((await liveChannel(a.id, n)).id);
    for (const [i, id] of ids.entries()) {
      const u = await mkPerson();
      expect((await call("POST", "/m/report", u.token, { kind: "live", id, reason: "broken" })).status).toBe(201);
      await identityDb().run("UPDATE mhub_reports SET created_at = ? WHERE item_id = ?", [when(i).toISOString(), id]);
    }
    const newest = (await identityDb().get("SELECT id FROM mhub_reports WHERE item_id = ?", [ids[3]]) as { id: string }).id;
    await resolveReport(b.id, newest, "dismiss");
    const old = await call("GET", "/m/admin/reports", a.token);
    expect(Object.keys(old.json)).toEqual(["reports"]);
    expect(old.json.reports.map((r: { item_id: string }) => r.item_id)).toEqual([ids[2], ids[1], ids[0], ids[3]]);
    for (const limit of [1, 2, 3]) expect(await walk("/m/admin/reports", "reports", a.token, limit)).toEqual(old.json.reports);
  });

  it("bad paging values are refused, a cursor of one list is not accepted by the other, and paging does not widen who may look", async () => {
    const a = await admin(), u = await mkPerson();
    for (let n = 1; n <= 2; n++) await source(a.id, n);
    const cursor = (await call("GET", "/m/admin/sources?limit=1", a.token)).json.next_cursor as string;
    expect(await call("GET", "/m/admin/sources?limit=201", a.token)).toMatchObject({ status: 400, json: { code: "bad_limit" } });
    expect(await call("GET", "/m/admin/reports?cursor=" + cursor, a.token)).toMatchObject({ status: 400, json: { code: "bad_cursor" } });
    expect((await call("GET", "/m/admin/sources?cursor=" + cursor, u.token)).status).toBe(403);
    expect((await call("GET", "/m/admin/reports?limit=1")).status).toBe(401);
  });

  it("a report sent twice with one Idempotency-Key is one report and the same answer; without a key it is refused as before", async () => {
    const a = await admin(), u = await mkPerson();
    const id = (await liveChannel(a.id, 1)).id;
    const body = { kind: "live", id, reason: "broken" }, key = { "idempotency-key": crypto.randomUUID() };
    expect(await call("POST", "/m/report", u.token, body, key)).toEqual({ status: 201, json: { ok: true }, replayed: null });
    expect(await call("POST", "/m/report", u.token, body, key)).toEqual({ status: 201, json: { ok: true }, replayed: "true" });
    expect(await reportCount()).toBe(1);
    expect(await call("POST", "/m/report", u.token, { ...body, reason: "other" }, key)).toMatchObject({ status: 422, json: { code: "idempotency_key_reused" } });
    expect(await call("POST", "/m/report", u.token, body)).toMatchObject({ status: 409, json: { code: "already_reported", error: "already_reported" } });
    expect(await (await idempotencyStore()).count()).toBe(1);
  });

  it("many copies of one report sent at once make one report and one record", async () => {
    const a = await admin(), u = await mkPerson();
    const id = (await liveChannel(a.id, 1)).id;
    const key = { "idempotency-key": crypto.randomUUID() };
    const all = await Promise.all(Array.from({ length: 8 }, () => call("POST", "/m/report", u.token, { kind: "live", id, reason: "wrong" }, key)));
    expect(all.filter((r) => r.status === 201 && !r.replayed)).toHaveLength(1);
    expect(all.every((r) => r.status === 201 || (r.status === 409 && r.json.code === "idempotency_in_progress"))).toBe(true);
    expect(await reportCount()).toBe(1);
    expect(await (await idempotencyStore()).count()).toBe(1);
  });

  it("an unsigned report with a key is refused by sign-in first and records nothing", async () => {
    expect((await call("POST", "/m/report", undefined, { kind: "live", id: "x", reason: "broken" }, { "idempotency-key": crypto.randomUUID() })).status).toBe(401);
    expect(await (await idempotencyStore()).count()).toBe(0);
  });
});
