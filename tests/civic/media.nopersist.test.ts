/**
 * Guards for "videos do not persist" (S-292, S-299): the media hub keeps a title, a link, an outlet and a time, never the media itself.
 * These tests fail when somebody adds a column for bytes, writes a file, proxies a stream, opens the browser policy to YouTube media or lets the
 * service worker keep outside content. Fixtures only: no feed, publisher or YouTube address is ever contacted.
 */
import express from "express";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, migrate, resetDbForTests } from "../../server/civic/core";
import * as hub from "../../server/civic/mediahub";
import { buildCsp } from "../../server/security";

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), "utf8");
const HUB_DIR = "server/civic/mediahub";
const hubSources = (): { file: string; text: string }[] =>
  fs.readdirSync(path.join(ROOT, HUB_DIR), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f))
    .map((f) => ({ file: f, text: read(path.join(HUB_DIR, f)) }));

/** A stand-in fetcher: answers every address with the same feed text. Nothing leaves the machine. */
const feedOf = (entries: { id: string; title: string; at: Date; link?: string }[]): hub.Fetcher => {
  const xml = `<?xml version="1.0"?><feed>${entries.map((e) => `<entry><title>${e.title}</title><link rel="alternate" href="${e.link ?? `https://www.youtube.com/watch?v=${e.id}`}"/><published>${e.at.toISOString()}</published></entry>`).join("")}</feed>`;
  return async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => xml });
};

async function fixtureSource(): Promise<string> {
  const s = await hub.addSource("fixture-admin-a", { kind: "news", name_en: "Guard Test Channel", site_url: "https://guard.example.org/", feed_url: "https://guard.example.org/feed.xml", permission_note: "Invented permission for a test fixture", permission_date: "2026-01-05", contact: "desk@guard.example.org" });
  await hub.enableSource("fixture-admin-b", s.id);
  return s.id;
}

beforeEach(() => { delete process.env.CIVIC_PREVIEW_SOURCES; delete process.env.CIVIC_DEMO_NEWS; resetDbForTests(); migrate(); });

describe("the media tables hold text about media, never media @E2E-475 ", () => {
  // The base columns must exist; the ones after the "+" arrived with the feed work (S-291). Anything else needs a reviewed change here.
  const EXPECTED = {
    mhub_news: { base: "id source_id title link snippet published_at fetched_at hidden", added: "is_video" },
    mhub_sources: { base: "id kind name_en name_te site_url feed_url stream_url allow state permission_note permission_date contact enabled created_by created_at enabled_by enabled_at last_fetch_at last_ok_at last_error health_ok health_at permission_by", added: "lang etag last_modified fail_count next_fetch_at" },
  };

  for (const [table, cols] of Object.entries(EXPECTED)) {
    it(`${table} has only the expected columns and none for bytes`, () => {
      const info = getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[];
      const names = info.map((c) => c.name);
      const base = cols.base.split(" "), allowed = new Set([...base, ...cols.added.split(" ")]);
      expect(base.filter((c) => !names.includes(c)), "a base column is missing").toEqual([]);
      expect(names.filter((c) => !allowed.has(c)), "an unexpected column").toEqual([]);
      expect(info.filter((c) => !/^(TEXT|INTEGER)$/i.test(c.type)).map((c) => `${c.name} ${c.type}`)).toEqual([]);
    });
  }

  it("the MySQL baseline gives these tables no binary column", () => {
    const sql = read("server/data/schema/identity.mysql.sql").replace(/`/g, "");
    for (const table of Object.keys(EXPECTED)) {
      const body = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${table} \\(([\\s\\S]*?)\\n\\)`, "i").exec(sql);
      expect(body, table).not.toBeNull();
      expect(body![1]).not.toMatch(/\b(TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB|BINARY|VARBINARY)\b/i);
    }
  });
});

describe("the media hub writes no file and uses no object store @E2E-475 ", () => {
  it("imports nothing that writes to disk or stores objects", () => {
    const sources = hubSources();
    expect(sources.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm)) {
        const spec = m[1];
        if (/^(node:)?(fs|fs\/promises|child_process)$/.test(spec) || /(^|\/)media(\/|$)|objectStore|^@aws-sdk\//i.test(spec)) bad.push(`${file}: ${spec}`);
      }
      const call = /\b(createWriteStream|writeFile(Sync)?|appendFile(Sync)?|putObject)\s*\(/.exec(text);
      if (call) bad.push(`${file}: ${call[1]}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("no media hub route hands out media bytes @E2E-475 ", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use("/m", hub.mediaRouter);
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); });

  it("the code never sends a file, a raw body or a piped stream to the reader", () => {
    // Only files that use Express: elsewhere `res` may be the answer we RECEIVE from a publisher.
    const routes = hubSources().filter(({ text }) => /from\s*["']express["']/.test(text));
    expect(routes.length).toBeGreaterThan(0);
    const bad = routes.flatMap(({ file, text }) => [...text.matchAll(/\bres(?:\.status\([^)]*\))?\.(sendFile|download|send|write|end|redirect)\s*\(|\.pipe\s*\(\s*res\b|\bpipeline\s*\([^;]*\bres\b/g)].map((m) => `${file}: ${m[0]}`));
    expect(bad).toEqual([]);
  });

  it("every GET route answers JSON, with a video and a live channel present", async () => {
    const id = await fixtureSource();
    await hub.refreshSource(id, feedOf([{ id: "aaaaaaaaaaa", title: "Fixture video", at: new Date(Date.now() - 60_000) }])); // also marks it read, so no route reads it again
    const live = await hub.addSource("fixture-admin-a", { kind: "live", name_en: "Guard Live", site_url: "https://guard.example.org/", stream_url: "https://www.youtube.com/watch?v=bbbbbbbbbbb", permission_note: "Invented permission for a test fixture", permission_date: "2026-01-05", contact: "desk@guard.example.org" });
    await hub.enableSource("fixture-admin-b", live.id);
    type Layer = { route?: { path: string; methods: Record<string, boolean> } };
    const gets = (hub.mediaRouter as unknown as { stack: Layer[] }).stack.filter((l) => l.route?.methods.get).map((l) => l.route!.path);
    expect(gets).toEqual(expect.arrayContaining(["/news", "/live"]));
    expect(gets.filter((p) => /\*|proxy|stream|media|file|content|thumb/i.test(p)), "a route that looks like it serves media").toEqual([]);
    for (const p of gets) {
      const r = await fetch(base + "/m" + p.replace(/:\w+/g, "x"), { redirect: "manual" });
      expect(r.headers.get("content-type") ?? "", p).toMatch(/^application\/json/);
      await r.arrayBuffer();
    }
  });
});

describe("the browser policy gives YouTube no media or connection of ours @E2E-475 ", () => {
  it("media-src and connect-src list no YouTube host, in development and when built", () => {
    for (const dev of [true, false]) {
      const csp = new Map(buildCsp(dev).split("; ").map((d) => { const [k, ...v] = d.split(" "); return [k, v.join(" ")] as const; }));
      for (const key of ["media-src", "connect-src"]) {
        expect(csp.get(key), key).toBeTruthy();
        expect(csp.get(key), `${key} (dev=${dev})`).not.toMatch(/youtube|youtu\.be|ytimg|googlevideo|\*|(^| )https:( |$)/i);
      }
    }
  });
});

describe("the service worker keeps same-origin static files only @E2E-475 ", () => {
  const ORIGIN = "https://pulse.example";
  /** Runs public/civic-sw.js against stand-ins and records what it answers from, or puts into, its cache. */
  function loadWorker() {
    const handlers: Record<string, (e: unknown) => void> = {};
    const kept: string[] = [];
    const url = (r: string | { url: string }) => new URL(typeof r === "string" ? r : r.url, ORIGIN).href;
    const cache = { addAll: async (l: string[]) => { kept.push(...l.map(url)); }, add: async (r: string) => { kept.push(url(r)); }, put: async (r: string | { url: string }) => { kept.push(url(r)); } };
    vm.runInNewContext(read("public/civic-sw.js"), {
      URL, Response, Promise,
      self: { location: { origin: ORIGIN }, addEventListener: (n: string, f: (e: unknown) => void) => { handlers[n] = f; }, skipWaiting: () => undefined, clients: { claim: () => undefined } },
      caches: { open: async () => cache, match: async () => undefined, keys: async () => [], delete: async () => true },
      fetch: async () => ({ ok: true, clone: () => ({}) }),
    });
    return {
      kept,
      async get(address: string, mode = "no-cors"): Promise<boolean> {
        let answered: Promise<unknown> | undefined;
        handlers.fetch({ request: { method: "GET", url: address, mode }, respondWith: (p: Promise<unknown>) => { answered = p; } });
        await answered; await new Promise((r) => setTimeout(r, 0));
        return answered !== undefined;
      },
      async precache(urls: string[]): Promise<void> {
        let done: Promise<unknown> | undefined;
        handlers.message({ data: { type: "precache", urls }, waitUntil: (p: Promise<unknown>) => { done = p; } });
        await done;
      },
    };
  }
  const OUTSIDE = ["https://www.youtube-nocookie.com/embed/aaaaaaaaaaa", "https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault.jpg", "https://stream.example.org/assets/live.mp4", `${ORIGIN}/api/v1/civic/media/watch`, `${ORIGIN}/api/v1/civic/media/news`, `${ORIGIN}/demo/sample-1.webm`];

  it("neither answers nor keeps outside content, the media API or a video file", async () => {
    const sw = loadWorker();
    for (const address of OUTSIDE) expect(await sw.get(address), address).toBe(false);
    await sw.precache(OUTSIDE);
    expect(sw.kept).toEqual([]);
  });

  it("still keeps our own static assets (so the check above is not vacuous)", async () => {
    const sw = loadWorker();
    expect(await sw.get(`${ORIGIN}/assets/index-abc.js`)).toBe(true);
    expect(sw.kept).toEqual([`${ORIGIN}/assets/index-abc.js`]);
  });
});

// The prune function belongs to the feed work (S-292). It is found by name so this file runs before and after that work is merged.
const pruneName = Object.keys(hub).find((k) => /^prune/i.test(k) && typeof (hub as Record<string, unknown>)[k] === "function");

describe("a video older than 12 hours leaves the table @E2E-476 ", () => {
  it.skipIf(!pruneName)(`prune deletes it and a later read does not bring it back${pruneName ? "" : " [SKIPPED: server/civic/mediahub exports no prune* function yet (S-292)]"}`, async () => {
    const prune = (hub as unknown as Record<string, (now: Date) => unknown>)[pruneName!];
    const now = new Date(), hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const old = { id: "oldoldoldol", title: "Video from thirteen hours ago", at: hoursAgo(13) };
    const headline = { id: "", title: "Headline from thirteen hours ago", at: hoursAgo(13), link: "https://guard.example.org/story-1" };
    const fresh = { id: "newnewnewne", title: "Video from one hour ago", at: hoursAgo(1) };
    const titles = () => (getDb().prepare("SELECT title FROM mhub_news ORDER BY title").all() as { title: string }[]).map((r) => r.title);
    const id = await fixtureSource();
    await hub.refreshSource(id, feedOf([old, headline]), hoursAgo(13)); // read when both were new
    expect(titles()).toEqual([headline.title, old.title]);
    await prune(now);
    expect(titles()).toEqual([headline.title]);
    await hub.refreshSource(id, feedOf([old, headline, fresh]), now); // the publisher's feed still lists the old video
    expect(titles()).toEqual([headline.title, fresh.title]);
  });
});

describe("preview sources are a staging setting only @E2E-477 ", () => {
  const set = (file: string, key: string) => new RegExp(`^\\s+${key}\\s*:\\s*(.+?)\\s*(#.*)?$`, "m").exec(read(file))?.[1];

  it("the staging stack runs as staging, with preview on, a heap limit under its memory limit and no local feed addresses", () => {
    const file = "deploy/docker-compose.staging.yml";
    expect(set(file, "NODE_ENV")).toBe("staging");
    expect(set(file, "CIVIC_PREVIEW_SOURCES")).toBe('"1"');
    expect(set(file, "NODE_OPTIONS")).toBe('"--max-old-space-size=256"');
    expect(set(file, "mem_limit")).toBe("384m");
    expect(set(file, "CIVIC_FEED_ALLOW_LOCAL")).toBeUndefined();
  });

  it("no production stack sets it, and production ignores it when it is set anyway", () => {
    for (const file of ["Dockerfile", "docker-compose.yml", "docker-compose.replicas.yml"]) expect(read(file), file).not.toMatch(/^[^#\n]*CIVIC_PREVIEW_SOURCES/m);
    const was = process.env.NODE_ENV;
    try {
      process.env.CIVIC_PREVIEW_SOURCES = "1";
      process.env.NODE_ENV = "production";
      expect(hub.previewSourcesEnabled()).toBe(false);
    } finally { process.env.NODE_ENV = was; delete process.env.CIVIC_PREVIEW_SOURCES; }
  });
});
