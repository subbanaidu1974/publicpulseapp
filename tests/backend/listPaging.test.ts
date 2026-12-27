/**
 * S-277 exit checklist, B3 "Growing lists page by cursor" and "Retryable writes accept an idempotency key".
 *
 * A guard, not a behaviour change. The behaviour of the paged routes is exercised end to end elsewhere (tests/civic/admin.test.ts, audit.public.test.ts,
 * mediahub.v2.test.ts, tests/http/paging.test.ts); this file pins WHICH list routes page, so one cannot quietly stop paging, and lists the ones that
 * do not (findings, recorded in docs/backend/EXIT_CHECKLIST.md). Source markers are read with regular expressions, so they are a tripwire, not a proof.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PAGE_DEFAULT, PAGE_MAX, PageError, encodeCursor, parsePage } from "../../server/http/paging";

const ROOT = process.cwd();
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
const inventory = read("docs/backend/ROUTE_INVENTORY.md");
const hasRoute = (method: string, rel: string, source: string) => inventory.split("\n").some((l) => l.startsWith(`| ${method} | \`${rel}\``) && l.includes(source));

interface ListRoute { method: "GET"; path: string; source: string; list: string; shape: ("string" | "number")[]; marker: RegExp }

/** Routes that page with the shared helper (server/http/paging.ts): `limit` 1..200 (default 50) and an opaque `next_cursor`. */
const SHARED: ListRoute[] = [
  { method: "GET", path: "/role-requests", source: "server/civic/admin/routes.ts", list: "role-requests", shape: ["string", "string"], marker: /parsePage\(req\.query, "role-requests"/ },
  { method: "GET", path: "/entries", source: "server/civic/admin/routes.ts", list: "audit-entries", shape: ["number"], marker: /parsePage\(req\.query, "audit-entries"/ },
  { method: "GET", path: "/news", source: "server/civic/mediahub/index.ts", list: "mhub-news", shape: ["string", "string"], marker: /parsePage\(req\.query, "mhub-news"/ },
  { method: "GET", path: "/videos", source: "server/civic/mediahub/index.ts", list: "mhub-videos", shape: ["string", "string"], marker: /parsePage\(req\.query, "mhub-videos"/ },
  { method: "GET", path: "/admin/sources", source: "server/civic/mediahub/index.ts", list: "mhub-sources", shape: ["string", "string"], marker: /parsePage\(req\.query, "mhub-sources"/ },
  { method: "GET", path: "/admin/reports", source: "server/civic/mediahub/index.ts", list: "mhub-reports", shape: ["number", "string", "string"], marker: /parsePage\(req\.query, "mhub-reports"/ },
  // S-277 (wave 9): the five lists that did not page
  { method: "GET", path: "/people/admin/requests", source: "server/people-api.ts", list: "people-requests", shape: ["string", "string"], marker: /parsePage\(req\.query, "people-requests"/ },
  { method: "GET", path: "/admin", source: "server/civic/videocast/index.ts", list: "vcast-admin", shape: ["string", "string"], marker: /parsePage\(req\.query, "vcast-admin"/ },
];

/** Routes whose handler is in routes.ts and whose paging is in the service file (through pageQuery, which calls parsePage). */
const VIA_SERVICE: { path: string; list: string; file: string; marker: RegExp }[] = [
  { path: "/officer/queue", list: "officer-queue", file: "server/civic/issues/routes.ts", marker: /pageQuery\(oldLimit\(req\.query\), "officer-queue"/ },
  { path: "/mine", list: "my-issues", file: "server/civic/issues/public.ts", marker: /pageQuery\(query, "my-issues"/ },
  { path: "/moderation/lexicon/changes", list: "lexicon-changes", file: "server/civic/issues/curation.ts", marker: /pageQuery\(query, "lexicon-changes"/ },
];

describe("lists that page keep paging (S-277 B3)", () => {
  it("the shared limit is 1..200, default 50, and a limit over the cap is refused for every paged list", () => {
    expect([PAGE_DEFAULT, PAGE_MAX]).toEqual([50, 200]);
    for (const r of SHARED) {
      expect(parsePage({ limit: String(PAGE_MAX) }, r.list, r.shape)).toEqual({ limit: PAGE_MAX, after: null });
      for (const limit of [String(PAGE_MAX + 1), "0", "99999"]) expect(() => parsePage({ limit }, r.list, r.shape), `${r.list} limit=${limit}`).toThrow(PageError);
      expect(parsePage({}, r.list, r.shape), `${r.list} is opt-in`).toBeNull();
      const wrong = encodeCursor("other-list", r.shape.map((t) => (t === "number" ? 1 : "x")));
      expect(() => parsePage({ cursor: wrong }, r.list, r.shape), `${r.list} refuses another list's cursor`).toThrow(PageError);
    }
  });

  it("each paged route still exists in the inventory and still calls parsePage with its list name", () => {
    for (const r of SHARED) {
      expect(hasRoute(r.method, r.path, r.source), `${r.method} ${r.path} in ROUTE_INVENTORY.md`).toBe(true);
      expect(read(r.source), `${r.source} pages ${r.path}`).toMatch(r.marker);
    }
  });

  it("every parsePage caller in server/ is in the list above (a new paged route has to be added here)", () => {
    const callers: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (e.name.endsWith(".ts") && p !== "server/http/paging.ts" && /\bparsePage\(/.test(read(p))) callers.push(p); } };
    walk("server");
    expect(callers.sort()).toEqual([...new Set([...SHARED.map((r) => r.source), "server/civic/issues/service.ts"])].sort()); // service.ts holds pageQuery, used by VIA_SERVICE
  });

  it("the officer queue, my issues and lexicon changes page through pageQuery (S-277)", () => {
    for (const r of VIA_SERVICE) {
      expect(hasRoute("GET", r.path, "server/civic/issues/routes.ts"), `GET ${r.path} in ROUTE_INVENTORY.md`).toBe(true);
      expect(read(r.file), `${r.file} pages ${r.path}`).toMatch(r.marker);
    }
    expect(read("server/civic/issues/service.ts")).toMatch(/parsePage\(query, list, shape\)/);
  });

  it("the routes with their own cursor keep a hard cap (issue list 100, feed 500, export capped, moderation queue 200, officer queue 200, library videos 200)", () => {
    const pub = read("server/civic/issues/public.ts");
    expect(pub).toMatch(/pageIssues\(q, now, 50, 100\)/); // GET /issues: default 50, most 100, next_cursor
    expect(pub).toMatch(/clampLimit\(q\.limit, 200, 500\)/); // GET /issues/feed: default 200, most 500, next_cursor
    expect(pub).toMatch(/pageIssues\(q, now, exportMaxRows\(\), exportMaxRows\(\)\)/); // GET /issues/export
    expect(read("server/civic/issues/curation.ts")).toMatch(/Math\.min\(Math\.max\(Math\.floor\(Number\(q\.limit\)\) \|\| 50, 1\), 200\)/); // moderation queue
    expect(read("server/civic/issues/service.ts")).toMatch(/: Math\.min\(Math\.max\(limit, 1\), 200\)/); // officer queue without limit/cursor: clamped to 200 as before
    expect(read("server/media/router.ts")).toMatch(/limit < 1 \|\| limit > 200/); // admin/library-videos
  });

  it("role requests and admin sources answer at most 200 and give next_cursor when there is more (S-277)", () => {
    expect(read("server/civic/admin/routes.ts")).toMatch(/asked \|\| cut\.next_cursor \? \{ next_cursor: cut\.next_cursor \}/);
    expect(read("server/civic/mediahub/index.ts")).toMatch(/asked \?\? \{ limit: 200, after: null \}/);
  });

  it("FINDINGS: what still does not page by cursor (a fixed cap, or the whole set of one person); change one and update the checklist row", () => {
    // without limit or cursor the answer is as it was (the newest 200 / 100): paging is opt-in
    expect(read("server/data/repos/peopleRequests.ts")).toMatch(/ORDER BY created_at DESC LIMIT 200/); // people requests without limit/cursor
    expect(read("server/civic/videocast/index.ts")).toMatch(/: await st\(\)\.listAdmin\(\)/); // videocast admin without limit/cursor
  });
});

describe("Idempotency-Key coverage (S-277 B3)", () => {
  const using: Record<string, number> = {};
  const walk = (d: string) => { for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (e.name.endsWith(".ts") && p !== "server/http/idempotency.ts") { const n = (read(p).match(/\bidempotent\(\)/g) ?? []).length; if (n) using[p] = n; } } };
  walk("server");

  it("exactly five writes use the middleware: issue report, me-too, issue confirm vote, media report, upload completion", () => {
    expect(using).toEqual({ "server/civic/issues/routes.ts": 3, "server/civic/mediahub/index.ts": 1, "server/media/router.ts": 1 });
  });

  it("the person-scoped vote (issue confirm) takes a key; broadcast answer and survey respond are anonymous by design (the middleware refuses to be mounted there)", () => {
    expect(hasRoute("POST", "/:id/answer", "server/civic/broadcast/index.ts")).toBe(true);
    expect(hasRoute("POST", "/:id/respond", "server/civic/surveys/credential.ts")).toBe(true);
    expect(hasRoute("POST", "/:id/confirm", "server/civic/issues/routes.ts")).toBe(true);
    expect(read("server/civic/issues/routes.ts")).toMatch(/r\.post\("\/:id\/confirm", auth, idempotent\(\), wrap\(/);
    expect(read("server/http/idempotency.ts")).toMatch(/Do NOT\s+\*? ?mount this\s+\*? ?on anonymous survey or broadcast answers/);
  });
});
