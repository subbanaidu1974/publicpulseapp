/**
 * Who may keep an answer, and how it is revalidated (S-268), checked over the route table with the requests of ./scenarios.ts against the whole
 * application on invented test data. This is the behaviour of one process; no proxy, CDN or read replica takes part.
 */
import express from "express";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AUTHZ, devOnly, parseLabel } from "../../server/authz/table";
import { createRefreshRouter } from "../../server/refresh";
import { buildApiApp } from "../../server/security";
import { contractKey, runScenarios, type Run, type Sample } from "./scenarios";

/** `immutable` is a promise that the bytes behind the address never change: only for addresses that name a version. */
const VERSIONED = ["GET /civic/media/blob", "GET /countday/{state}/snapshots/{seq}"]; // the blob address carries the digest of the bytes (object key public/<sha256>-<id>)

/** Civic reads that another party may keep, because they hold only what is published to everyone. A new one is a decision, not an accident. */
const CIVIC_PUBLIC_COPIES = [
  "GET /civic/consultations", "GET /civic/consultations/{id}", "GET /civic/consultations/{id}/clauses/{n}", "GET /civic/consultations/{id}/clauses/{n}/audio/{group}",
  "GET /civic/consultations/{id}/closing-report", "GET /civic/consultations/{id}/comments", "GET /civic/consultations/{id}/figures", "GET /civic/consultations/{id}/log",
  "GET /civic/issues", "GET /civic/issues/categories", "GET /civic/issues/export", "GET /civic/issues/feed", "GET /civic/issues/{id}",
  "GET /civic/media/blob", "GET /civic/media/{mediaId}/content", // a ready public object (here a poster) is published to everyone; a private one is `no-store`
  "GET /civic/officers/domains", "GET /civic/representatives/schemes",
  "GET /civic/surveys", "GET /civic/surveys/registry/log", "GET /civic/surveys/{id}", "GET /civic/surveys/{id}/credential/key", "GET /civic/surveys/{id}/results", "GET /civic/surveys/{id}/results/method",
];
/** Signed-in civic reads that are not `no-store`, each with the reason. */
const CIVIC_SIGNED_IN_KEPT: Record<string, string> = {
  "GET /civic/issues/media/{id}": "private, max-age=3600", // a photo the caller may see, kept by the caller's own browser only
  "GET /civic/scope/export": "public, max-age=300", // the same bytes and headers as the public export, by design
};

/** Reads that answer 304 only to their exact tag, each with the reason. */
const EXACT_TAG_ONLY: Record<string, string> = {
  "GET /civic/consultations/{id}/clauses/{n}/audio/{group}": "compares If-None-Match as one exact string (server/civic/consultations/staff.ts)",
};

interface Again { key: string; url: string; first: number; cache: string; etag: string; exact: number; exactBody: number; listed: number; other: number; head: number; headEtag: string; headCache: string }
let run: Run;
const again: Again[] = [];
let refused: { status: number; cache: string | null };

const label = new Map([...AUTHZ].filter(([k]) => k.includes(" /api/v1/") && !devOnly(k.split(" ")[1])).map(([k, r]) => [contractKey(k), parseLabel(r.auth).kind]));
const reads = () => run.samples.filter((s) => s.key.startsWith("GET "));
const kept = (cache: string | null) => !!cache && !/no-store/.test(cache);

beforeAll(async () => {
  run = await runScenarios(async (base, samples) => {
    const seen = new Set<string>();
    for (const s of samples.filter((x: Sample) => x.key.startsWith("GET ") && !x.signedIn && kept(x.cache))) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      // max-age=0 is what a browser sends when it revalidates; without it fetch adds `no-cache`, which asks for the whole answer again.
      const get = async (headers: Record<string, string> = {}, method = "GET") => { const r = await fetch(base + s.url, { method, headers: { "cache-control": "max-age=0", ...headers } }); return { r, text: await r.text() }; };
      const first = await get();
      const etag = first.r.headers.get("etag") ?? "";
      const exact = await get({ "if-none-match": etag });
      const listed = await get({ "if-none-match": `"something-else", W/${etag.replace(/^W\//, "")}` });
      const other = await get({ "if-none-match": '"something-else"' });
      const head = await get({}, "HEAD");
      again.push({ key: s.key, url: s.url, first: first.r.status, cache: first.r.headers.get("cache-control") ?? "", etag, exact: exact.r.status, exactBody: exact.text.length, listed: listed.r.status, other: other.r.status, head: head.r.status, headEtag: head.r.headers.get("etag") ?? "", headCache: head.r.headers.get("cache-control") ?? "" });
    }
    const r = await fetch(base + "/api/v1/civic/identity/me");
    refused = { status: r.status, cache: r.headers.get("cache-control") };
  });
}, 120_000);

// A signed link's max-age is the time left until it expires, so the HEAD asked a moment after the GET may read one second less. Everything else must be equal.
const sameCaching = (x: string, y: string): boolean => {
  const age = (v: string): number | null => { const m = /max-age=(\d+)/.exec(v); return m ? Number(m[1]) : null; };
  const [ax, ay] = [age(x), age(y)];
  if (ax === null || ay === null) return x === y;
  return Math.abs(ax - ay) <= 2 && x.replace(/max-age=\d+/, "") === y.replace(/max-age=\d+/, "");
};

describe("public reads (S-268) @E2E-378", () => {
  it("every public read says who may keep it, and one that may be kept carries an ETag", () => {
    const bad = reads().filter((s) => label.get(s.key) === "public").filter((s) => !s.cache || (kept(s.cache) && !s.etag)).map((s) => `${s.key} cache=${s.cache} etag=${s.etag}`);
    expect(bad).toEqual([]);
  });

  it("only an address that names a version is immutable", () => {
    expect([...new Set(run.samples.filter((s) => /immutable/.test(s.cache ?? "")).map((s) => s.key))]).toEqual(VERSIONED);
  });

  it("asked again, a copy that is still current is answered 304 without a body, also from a list or a weak tag", () => {
    expect(again.length).toBeGreaterThan(50);
    const bad = again.filter((a) => a.first !== 200 || a.exact !== 304 || a.exactBody !== 0 || a.listed !== (EXACT_TAG_ONLY[a.key] ? 200 : 304) || a.other !== 200)
      .map((a) => `${a.url} first=${a.first} exact=${a.exact}/${a.exactBody} listed=${a.listed} other=${a.other}`);
    expect(bad).toEqual([]);
  });

  it("an answer that carries its own time keeps its tag until the data changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-"));
    fs.mkdirSync(path.join(dir, "data", "generated"), { recursive: true });
    const write = (asOf: string) => fs.writeFileSync(path.join(dir, "data", "generated", "manifest.json"), JSON.stringify({ datasets: [{ id: "invented", path: "x.json", asOf, demo: true }] }));
    write("2026-01-01");
    let now = new Date("2026-02-01T10:00:00Z");
    const server = buildApiApp({ dev: false, apiRouter: createRefreshRouter({ baseDir: dir, now: () => now }) }).listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/data-freshness`;
      const ask = (tag?: string) => fetch(url, { headers: { "cache-control": "max-age=0", ...(tag ? { "if-none-match": tag } : {}) } });
      const tag = (await ask()).headers.get("etag")!;
      expect(tag).toMatch(/^W\//);
      now = new Date("2026-02-01T11:00:00Z");
      expect((await ask(tag)).status).toBe(304);
      now = new Date("2026-02-02T11:00:00Z"); // the age of the dataset is one day more
      expect((await ask(tag)).status).toBe(200);
      write("2026-01-31");
      expect((await ask(tag)).status).toBe(200);
    } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("HEAD answers with the validator and the caching of GET", () => {
    const bad = again.filter((a) => a.head !== 200 || a.headEtag !== a.etag || !sameCaching(a.headCache, a.cache)).map((a) => `${a.url} head=${a.head} etag ${a.etag} / ${a.headEtag} cache ${a.cache} / ${a.headCache}`);
    expect(bad).toEqual([]);
  });

  it("a browser on a listed origin may revalidate and may read the tag; another origin may not ask at all", async () => {
    const server = buildApiApp({ dev: false, apiRouter: express.Router(), env: { CORS_ORIGINS: "https://app.example.org" } }).listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const ask = (origin: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/thing`, { method: "OPTIONS", headers: { origin } });
      const yes = await ask("https://app.example.org");
      expect(yes.status).toBe(204);
      expect(yes.headers.get("access-control-allow-headers")).toBe("Content-Type,Authorization,Idempotency-Key,If-None-Match");
      expect(yes.headers.get("access-control-expose-headers")).toBe("ETag");
      const no = await ask("https://elsewhere.example.org");
      expect(no.status).toBe(403);
      expect(no.headers.get("access-control-allow-headers")).toBeNull();
    } finally { server.close(); }
  });

  it("the ETag follows the data: after a change the old tag gets the new answer", async () => {
    let version = 1;
    const router = express.Router();
    router.get("/thing", (_req, res) => { res.json({ version }); });
    const server = buildApiApp({ dev: false, apiRouter: router }).listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/thing`;
      const old = (await fetch(url)).headers.get("etag")!;
      expect((await fetch(url, { headers: { "if-none-match": old } })).status).toBe(304);
      version = 2;
      const next = await fetch(url, { headers: { "if-none-match": old } });
      expect(next.status).toBe(200);
      expect(await next.json()).toEqual({ version: 2 });
      expect(next.headers.get("etag")).not.toBe(old);
    } finally { server.close(); }
  });
});

describe("civic reads (S-268) @E2E-379", () => {
  const civic = () => reads().filter((s) => s.key.startsWith("GET /civic/"));

  it("every civic read says who may keep it", () => {
    expect(civic().filter((s) => !s.cache).map((s) => s.key)).toEqual([]);
  });

  it("a signed-in civic read is kept by nobody, apart from the listed ones", () => {
    const signed = civic().filter((s) => label.get(s.key) !== "public" && kept(s.cache));
    expect(signed.filter((s) => CIVIC_SIGNED_IN_KEPT[s.key] !== s.cache).map((s) => `${s.key} ${s.cache}`)).toEqual([]);
    expect(Object.keys(CIVIC_SIGNED_IN_KEPT).filter((k) => !signed.some((s) => s.key === k))).toEqual([]);
  });

  it("a public civic read may be kept only if it is listed", () => {
    const found = [...new Set(civic().filter((s) => label.get(s.key) === "public" && kept(s.cache) && !/^no-cache/.test(s.cache!)).map((s) => s.key))].sort();
    expect(found).toEqual([...CIVIC_PUBLIC_COPIES].sort());
  });

  it("a refusal is not kept either", () => {
    expect(refused).toEqual({ status: 401, cache: "no-store" });
  });
});
