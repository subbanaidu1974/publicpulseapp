import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { identitySqliteObjects } from "../../scripts/identity-schema-lib";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { createIssuesRouter } from "../../server/civic/issues/routes";
import { clock, grantRoleAsync } from "../../server/civic/issues/service";
import { resetLexiconCache } from "../../server/civic/issues/moderation";
import { SqliteDb, type Db } from "../../server/data";
import { LexiconChanges } from "../../server/data/repos/lexiconChanges";
import { PeopleRequests } from "../../server/data/repos/peopleRequests";
import { VideoStore } from "../../server/data/repos/videocast";
import { cmpKey, pageFrom, parsePage } from "../../server/http/paging";

/**
 * S-277: the five lists the backend checklist said were not paged (officer queue, people requests, videocast admin, my issues, lexicon changes) page by
 * cursor, in the repository's existing style (server/http/paging.ts): opt-in with `limit` / `cursor`, newest first (the officer queue in due order),
 * the first page is the same rows in the same order as the answer without paging, and `next_cursor` is added. Without `limit` or `cursor` nothing changes.
 */
async function sqlite(tables: string[], objects: () => { type: string; tbl_name: string; sql: string }[]): Promise<Db> {
  const db = SqliteDb.open(":memory:");
  const o = objects().filter((x) => tables.includes(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return db;
}
/** Every page of a list by cursor until `null`; returns the ids page by page. */
async function walk<T>(first: (after: [string, string] | null, n: number) => Promise<T[]>, key: (r: T) => [string, string], limit: number): Promise<T[][]> {
  const pages: T[][] = [];
  let after: [string, string] | null = null;
  for (;;) {
    const rows = await first(after, limit + 1);
    const shown = rows.slice(0, limit);
    pages.push(shown);
    if (rows.length <= limit) return pages;
    after = key(shown[shown.length - 1]);
  }
}

describe("paged lists, in the store @E2E-520", () => {
  it("people requests: the first page is the newest rows in the unpaged order, and the pages together are the whole list", async () => {
    const db = await sqlite(["people_requests", "people_takedowns"], identitySqliteObjects);
    const r = new PeopleRequests(db);
    for (let i = 1; i <= 7; i++) await r.insertRequest({ id: "req_" + i, created_at: `2026-11-27T10:00:${String(i % 3).padStart(2, "0")}.000Z`, kind: "takedown", page: "/p", target_kind: "photo", target_key: "k" + i, reason: "r", contact_enc: null, sla_days: 7, sla_due: "2026-12-04T10:00:00.000Z" });
    const all = (await r.listRequests()).map((x) => x.id);
    const pages = await walk((a, n) => r.listRequestsAfter(undefined, a, n), (x) => [x.created_at, x.id], 3);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    expect(pages.flat().map((x) => x.id).sort()).toEqual([...all].sort());
    expect(pages[0].map((x) => x.created_at)).toEqual((await r.listRequests()).slice(0, 3).map((x) => x.created_at)); // same first rows
    await r.closeRequest("req_2", "resolved", "2026-11-27T12:00:00.000Z", "x");
    expect((await r.listRequestsAfter("resolved", null, 5)).map((x) => x.id)).toEqual(["req_2"]);
    await db.close();
  });

  it("videocast admin list pages newest first and the first page equals the unpaged list", async () => {
    const db = await sqlite(["vcast_videos", "vcast_windows", "vcast_views"], identitySqliteObjects);
    const s = new VideoStore(db);
    for (let i = 1; i <= 5; i++) await s.insert({ id: "v" + i, title_en: "T" + i, title_te: "టి" + i, note_en: null, note_te: null, media_url: `https://media.example.org/${i}.mp4`, kind: "video", credit: "c", created_by: "a", at: `2026-11-28T10:00:0${i}.000Z`, publish_at: null, library: 0, transcript: null } as never);
    const unpaged = (await s.listAdmin()).map((v) => v.id);
    const pages = await walk((a, n) => s.listAdminAfter(a, n), (v) => [v.created_at, v.id], 2);
    expect(pages.flat().map((v) => v.id)).toEqual(unpaged);
    expect(pages[0].map((v) => v.id)).toEqual(unpaged.slice(0, 2));
    await db.close();
  });

  it("lexicon changes page newest first, filtered by status", async () => {
    const db = await sqlite(["lexicon_change"], issuesSqliteObjects);
    const s = new LexiconChanges(db);
    for (let i = 1; i <= 5; i++) await s.insert({ id: "c" + i, op: "add", list: "abuse.en", term: "t" + i, proposer_id: "a", note: null, created_at: `2026-11-29T10:00:0${i}.000Z` });
    const unpaged = (await s.list("pending")).map((c) => c.id);
    const pages = await walk((a, n) => s.listAfter("pending", a, n), (c) => [c.created_at, c.id], 2);
    expect(pages.flat().map((c) => c.id)).toEqual(unpaged);
    expect(await s.listAfter("approved", null, 5)).toEqual([]);
    await db.close();
  });

  it("the in-memory page helper skips to the cursor in either order and gives no cursor on the last page", () => {
    const rows = [5, 4, 3, 2, 1].map((n) => ({ id: "r" + n, at: "t" + n }));
    const p1 = pageFrom(rows, { limit: 2, after: null }, "x", (r) => [r.at, r.id], "desc");
    expect(p1.rows.map((r) => r.id)).toEqual(["r5", "r4"]);
    const next = parsePage({ limit: "2", cursor: p1.next_cursor! }, "x", ["string", "string"])!;
    const p2 = pageFrom(rows, next, "x", (r) => [r.at, r.id], "desc");
    expect(p2.rows.map((r) => r.id)).toEqual(["r3", "r2"]);
    const p3 = pageFrom(rows, parsePage({ limit: "2", cursor: p2.next_cursor! }, "x", ["string", "string"])!, "x", (r) => [r.at, r.id], "desc");
    expect(p3.rows.map((r) => r.id)).toEqual(["r1"]);
    expect(p3.next_cursor).toBeNull();
    expect(cmpKey(["a", "b"], ["a", "c"])).toBeLessThan(0);
  });
});

describe("paged lists, on the routes @E2E-520", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "civic-pages-"));
  const lexFile = path.join(tmp, "lexicon.json");
  process.env.CIVIC_LEXICON_FILE = lexFile;
  let server: Server, base = "";
  const T0 = new Date("2026-03-01T10:00:00Z");
  async function call(method: string, p: string, who: string, body?: unknown) {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json", "x-person": who }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/issues", createIssuesRouter((req, res, next) => { const p = req.header("x-person"); if (!p) return void res.status(401).json({ error: "auth" }); req.person = { id: p, tier: "T1" }; next(); }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/issues`;
  });
  afterAll(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  beforeEach(async () => {
    fs.copyFileSync(path.resolve("data/civic/moderation-lexicon.json"), lexFile);
    resetLexiconCache();
    resetDbForTests(); migrate(); await loadDemoGeoAsync();
    let n = 0;
    clock.now = () => new Date(T0.getTime() + n++ * 60_000); // each call a minute later, so reports differ in time
    await grantRoleAsync("mod-1", "moderator", null, null, "Moderator 1");
    await grantRoleAsync("off-1", "officer", null, null, "officer");
  });
  const texts = ["handpump near temple dry since monday", "culvert collapsed beside the primary school", "streetlight dark along market lane", "clinic roof leaking during rain", "garbage heap blocking canal outlet", "pothole outside bus depot gate", "transformer humming loudly behind granary"];
  const reportMany = async (who: string, k: number) => { const ids: string[] = []; for (let i = 0; i < k; i++) { const r = await call("POST", "/", who, { category: "water", village_lgd: "DEMO-V-KLR", description_en: texts[i] }); expect(r.status).toBe(201); ids.push(r.body.id); } return ids; };

  it("my issues: without paging every report as before; with limit and cursor the same rows in pages, newest first", async () => {
    await reportMany("p1", 5);
    const all = await call("GET", "/mine", "p1");
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(5);
    expect("next_cursor" in all.body).toBe(false);
    const first = await call("GET", "/mine?limit=2", "p1");
    expect(first.body.items.map((i: any) => i.id)).toEqual(all.body.items.slice(0, 2).map((i: any) => i.id));
    expect(Object.keys(first.body.items[0]).sort()).toEqual(Object.keys(all.body.items[0]).sort()); // no shape change
    const seen = [...first.body.items.map((i: any) => i.id)];
    let cursor = first.body.next_cursor as string | null;
    while (cursor) { const p = await call("GET", `/mine?limit=2&cursor=${cursor}`, "p1"); seen.push(...p.body.items.map((i: any) => i.id)); cursor = p.body.next_cursor; }
    expect(seen).toEqual(all.body.items.map((i: any) => i.id));
    expect((await call("GET", "/mine?limit=0", "p1")).status).toBe(400);
    expect((await call("GET", "/mine?cursor=nonsense", "p1")).body.code).toBe("bad_cursor");
    expect((await call("GET", "/mine?limit=2", "someone-else")).body.items).toEqual([]);
  });

  it("lexicon changes page newest first and the first page equals the unpaged list", async () => {
    for (let i = 0; i < 5; i++) expect((await call("POST", "/moderation/lexicon/changes", "mod-1", { op: "add", list: "abuse.en", term: "paged-term-" + i })).status).toBe(201);
    const all = await call("GET", "/moderation/lexicon/changes", "mod-1");
    expect(all.body.items).toHaveLength(5);
    expect("next_cursor" in all.body).toBe(false);
    const seen: string[] = [];
    let cursor: string | null = null, firstPage: any = null;
    do {
      const p: any = await call("GET", `/moderation/lexicon/changes?limit=2${cursor ? "&cursor=" + cursor : ""}`, "mod-1");
      firstPage ??= p.body;
      seen.push(...p.body.items.map((i: any) => i.id));
      cursor = p.body.next_cursor;
    } while (cursor);
    expect(seen.sort()).toEqual(all.body.items.map((i: any) => i.id).sort());
    expect(firstPage.items.map((i: any) => i.id)).toEqual(all.body.items.slice(0, 2).map((i: any) => i.id));
  });

  it("officer queue: the first page is the first rows of the whole queue in due order, and the cursor goes on from there", async () => {
    await reportMany("p1", 6);
    const whole = await call("GET", "/officer/queue", "off-1");
    expect(whole.status).toBe(200);
    expect(whole.body.items).toHaveLength(6);
    expect("next_cursor" in whole.body).toBe(false);
    expect((await call("GET", "/officer/queue?limit=500", "off-1")).body.items).toHaveLength(6); // an out-of-range limit without cursor is clamped, as before
    const first = await call("GET", "/officer/queue?limit=4", "off-1");
    expect(first.body.items.map((i: any) => i.id)).toEqual(whole.body.items.slice(0, 4).map((i: any) => i.id));
    expect(first.body.role).toEqual(whole.body.role);
    const second = await call("GET", `/officer/queue?limit=4&cursor=${first.body.next_cursor}`, "off-1");
    expect(second.body.items.map((i: any) => i.id)).toEqual(whole.body.items.slice(4).map((i: any) => i.id));
    expect(second.body.next_cursor).toBeNull();
    expect((await call("GET", "/officer/queue?limit=4&cursor=bad", "off-1")).status).toBe(400);
    expect((await call("GET", "/officer/queue?limit=4", "p1")).status).toBe(403);
  });
});

describe("the store list names the media hub and video tables @E2E-521", () => {
  it("mhub_* and vcast_* tables are listed for the identity store, every one the MySQL baseline creates, and no foreign key leaves the store", async () => {
    const { STORE_TABLES, ownerOfTable } = await import("../../server/civic/core/stores");
    const ddl = fs.readFileSync(path.resolve("server/data/schema/identity.mysql.sql"), "utf8");
    const inBaseline = [...ddl.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+`((?:mhub|vcast)_[a-z_0-9]+)`/gi)].map((m) => m[1]).sort();
    expect(inBaseline).toEqual(["mhub_counts", "mhub_news", "mhub_reports", "mhub_sources", "vcast_videos", "vcast_windows"]);
    for (const t of inBaseline) { expect(STORE_TABLES.identity, t).toContain(t); expect(ownerOfTable(t), t).toBe("identity"); }
    for (const other of ["issues", "survey", "audit"] as const) expect(STORE_TABLES[other].filter((t) => /^(mhub|vcast)_/.test(t))).toEqual([]);
  });

  it("the tables really are created in the identity store, and the placement check passes with them listed", async () => {
    resetDbForTests(); migrate();
    const { getStore, assertStorePlacement } = await import("../../server/civic/core/stores");
    await import("../../server/civic/mediahub");
    await import("../../server/civic/videocast");
    resetDbForTests(); migrate();
    const names = (getStore("identity").prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["mhub_sources", "mhub_news", "mhub_counts", "mhub_reports", "vcast_videos", "vcast_windows"]) expect(names, t).toContain(t);
    expect(() => assertStorePlacement()).not.toThrow();
  });
});
