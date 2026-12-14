import { ON_MYSQL } from "./mysqlapp/tables";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { defaultJobs, jobsStatus, resetJobsForTests, runJob, startJobs, type JobDef } from "../../server/civic/jobs";
import {
  FEED_CONCURRENCY, addSource, addVideoLink, countClick, enableSource, getSource, liveChannels, mediaRouter, newsFor, pruneNews, refreshDue, refreshSource, watchFor,
  type Fetcher,
} from "../../server/civic/mediahub";
import { mkPerson } from "./notify/helpers";
import { identityDb } from "../../server/civic/core/asyncBridge";

// Every feed here is a stand-in function or a local address: nothing outside is contacted.
let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use("/m", mediaRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); });
afterEach(() => { resetJobsForTests(); delete process.env.CIVIC_PREVIEW_SOURCES; });

const NOW = new Date("2026-11-26T10:00:00.000Z");
const MIN = 60_000, HOUR = 3_600_000;
const after = (ms: number) => new Date(NOW.getTime() + ms);
const before = (ms: number) => new Date(NOW.getTime() - ms);
const admin = async () => { const p = await mkPerson(); await grantRoleAsync("system", p.id, "admin"); return p; };
const rss = (items: { t: string; l: string; d: Date; desc?: string }[]) =>
  `<rss><channel>${items.map((i) => `<item><title>${i.t}</title><link>${i.l}</link><pubDate>${i.d.toUTCString()}</pubDate><description>${i.desc ?? ""}</description></item>`).join("")}</channel></rss>`;
const answer = (status: number, body = "", headers: Record<string, string> = {}) =>
  ({ ok: status >= 200 && status < 300, status, text: async () => body, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } });
const feed = (body: string): Fetcher => async () => answer(200, body);

async function outlet(n: number, o: { state?: string; lang?: string; allow?: string; at?: Date } = {}) {
  const a = await admin(), b = await admin(), at = o.at ?? NOW;
  const s = await addSource(a.id, { kind: "news", name_en: "Outlet " + n, site_url: `https://o${n}.example.net/`, feed_url: `https://o${n}.example.net/feed.xml`, allow: o.allow ?? "headline", state: o.state ?? "AP", lang: o.lang, permission_note: "Invented permission for a test", permission_date: "2026-11-20", contact: "desk@example.net" }, at);
  await enableSource(b.id, s.id, at);
  return s.id;
}
const get = async (p: string) => { const r = await fetch(base + p); return { status: r.status, json: await r.json(), cache: r.headers.get("cache-control") }; };
const rows = async () => await identityDb().all("SELECT title, link, snippet, is_video FROM mhub_news ORDER BY title") as { title: string; link: string; snippet: string | null; is_video: number }[];

describe("scheduled refresh: one pass, bounded, backing off (S-288) @E2E-455", () => {
  it("callers that arrive while a pass runs share it, each feed is read once, and never more than four at a time", async () => {
    for (let n = 1; n <= 11; n++) await outlet(n);
    const reads: string[] = [];
    let flying = 0, most = 0;
    const slow: Fetcher = async (url) => {
      reads.push(url);
      most = Math.max(most, ++flying);
      await new Promise((r) => setTimeout(r, ON_MYSQL ? 200 : 15)); // long enough for four to be in flight despite the database writes between reads
      flying--;
      return answer(200, rss([]));
    };
    const first = refreshDue(slow, NOW);
    const others = [refreshDue(slow, NOW), refreshDue(slow, after(HOUR))];
    for (const p of others) expect(p).toBe(first);
    await Promise.all([first, ...others]);
    expect(reads).toHaveLength(11);
    expect(new Set(reads).size).toBe(11);
    expect(most).toBe(FEED_CONCURRENCY);
    const next = refreshDue(slow, after(16 * MIN));
    expect(next).not.toBe(first); // a finished pass does not stand in for the next one
    await next;
    expect(reads).toHaveLength(22);
  });

  it("a failing feed waits twice as long each time, up to six hours, and a success starts again", async () => {
    const id = await outlet(1);
    let status = 500, reads = 0;
    const f: Fetcher = async () => { reads++; return answer(status, rss([])); };
    let at = NOW;
    for (const [i, wait] of [15, 30, 60, 120, 240, 360, 360].entries()) {
      await refreshDue(f, at);
      expect(reads).toBe(i + 1);
      expect(await getSource(id)).toMatchObject({ fail_count: i + 1, next_fetch_at: new Date(at.getTime() + wait * MIN).toISOString() });
      await refreshDue(f, new Date(at.getTime() + wait * MIN - 1000));
      expect(reads, "not before its time").toBe(i + 1);
      at = new Date(at.getTime() + wait * MIN + 1000);
    }
    status = 200;
    await refreshDue(f, at);
    expect(await getSource(id)).toMatchObject({ fail_count: 0, next_fetch_at: null, last_error: null, last_ok_at: at.toISOString() });
  });

  it("a 429 is honoured up to six hours, as seconds or as a date; the admin's refresh does not wait", async () => {
    const id = await outlet(1);
    const limited = (retry: string): Fetcher => async () => answer(429, "", { "retry-after": retry });
    for (const [retry, wait] of [["7200", 2 * HOUR], [after(3 * HOUR).toUTCString(), 3 * HOUR], ["999999", 6 * HOUR]] as const) {
      await identityDb().run("UPDATE mhub_sources SET fail_count = 0 WHERE id = ?", [id]);
      await expect(refreshSource(id, limited(retry), NOW)).rejects.toThrow(/429/);
      expect((await getSource(id)).next_fetch_at, retry).toBe(after(wait).toISOString());
    }
    let reads = 0;
    await refreshSource(id, async () => { reads++; return answer(200, rss([])); }, after(MIN));
    expect(reads).toBe(1);
    expect(await getSource(id)).toMatchObject({ fail_count: 0, next_fetch_at: null });
  });

  it("sends the publisher's ETag and Last-Modified back, and 304 is a success", async () => {
    const id = await outlet(1);
    const sent: (Record<string, string> | undefined)[] = [];
    const f: Fetcher = async (_u, init) => {
      sent.push(init.headers);
      return sent.length === 1 ? answer(200, rss([{ t: "A first story", l: "https://o1.example.net/a", d: NOW }]), { etag: '"v1"', "last-modified": "Thu, 26 Nov 2026 09:00:00 GMT" }) : answer(304);
    };
    expect(await refreshSource(id, f, NOW)).toEqual({ added: 1 });
    expect(await refreshSource(id, f, after(20 * MIN))).toEqual({ added: 0 });
    expect(sent).toEqual([{}, { "if-none-match": '"v1"', "if-modified-since": "Thu, 26 Nov 2026 09:00:00 GMT" }]);
    expect(await getSource(id)).toMatchObject({ etag: '"v1"', last_ok_at: after(20 * MIN).toISOString(), last_error: null, fail_count: 0 });
  });

  it("the job is registered, runs soon after the start, and deletes and reads without a visitor", async () => {
    const job = defaultJobs().find((j) => j.name === "mediaRefresh")!;
    expect(job).toMatchObject({ intervalMs: 5 * MIN, runAtStartMs: 5000 });
    const id = await outlet(1, { at: new Date() });
    // the job uses the default fetcher, so the stand-in for the outlet is a local address
    await identityDb().run("UPDATE mhub_sources SET feed_url = ? WHERE id = ?", [base + "/m/preview", id]);
    await identityDb().run("INSERT INTO mhub_news (id,source_id,title,link,published_at,fetched_at) VALUES ('old',?,'Old story','https://o1.example.net/old',?,?)", [id, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
    startJobs({ force: true, jobs: [{ ...job, runAtStartMs: 10 } as JobDef] });
    await vi.waitFor(() => expect(jobsStatus().jobs[0]).toMatchObject({ runs: 1, lastOk: true, lastResult: { deleted: { videos: 0, headlines: 1, counts: 0 } } }), { timeout: 20_000 });
    expect((await getSource(id)).last_fetch_at).not.toBeNull();
    expect(runJob("mediaRefresh")).toBe(true);
    await vi.waitFor(() => expect(jobsStatus().jobs[0].runs).toBe(2), { timeout: 20_000 });
  });

  it("the public reads write the preview setting only when it or the database changed", async () => {
    const note = async () => (await identityDb().get("SELECT enabled, enabled_at FROM mhub_sources WHERE id = 'cand-live-dw'") as { enabled: number; enabled_at: string | null });
    process.env.CIVIC_PREVIEW_SOURCES = "1";
    await get("/m/live");
    expect((await note()).enabled).toBe(1);
    await identityDb().run("UPDATE mhub_sources SET enabled = 0, enabled_by = NULL, permission_note = NULL WHERE id = 'cand-live-dw'");
    await get("/m/live");
    expect((await note()).enabled, "a second read writes nothing").toBe(0);
    resetDbForTests(); migrate();
    await get("/m/live");
    expect((await note()).enabled, "a new database is applied").toBe(1);
    delete process.env.CIVIC_PREVIEW_SOURCES;
    await get("/m/live");
    expect((await note()).enabled).toBe(0);
  });
});

describe("the new columns and the languages of the loaded sources (S-291) @E2E-456", () => {
  it("every loaded source has a language; an admin may give one, and a wrong one is refused", async () => {
    for (const [id, lang] of [["cand-ntv", "te"], ["cand-yt-etv", "te"], ["cand-live-abn", "te"], ["cand-feed-pib", "hi"], ["cand-live-sansad", "hi"], ["cand-hindu-ap", "en"], ["cand-live-dw", "en"]]) expect((await getSource(id)).lang, id).toBe(lang);
    expect((await identityDb().get("SELECT COUNT(*) c FROM mhub_sources WHERE lang IS NULL") as { c: number }).c).toBe(0);
    expect((await getSource(await outlet(1))).lang).toBeNull();
    expect((await getSource(await outlet(2, { lang: "hi" }))).lang).toBe("hi");
    await expect(outlet(3, { lang: "fr" })).rejects.toThrow(/lang must be/);
  });

  it("the admin list shows language, failures and next try, and never the validators", async () => {
    const a = await admin(), id = await outlet(1, { lang: "te" });
    await expect(refreshSource(id, async () => answer(500), NOW)).rejects.toThrow(/500/);
    await identityDb().run("UPDATE mhub_sources SET etag = 'x', last_modified = 'y' WHERE id = ?", [id]);
    const r = await fetch(base + "/m/admin/sources", { headers: { authorization: "Bearer " + a.token } });
    const s = ((await r.json()) as { sources: Record<string, unknown>[] }).sources.find((x) => x.id === id)!;
    expect(s).toMatchObject({ lang: "te", fail_count: 1, next_fetch_at: after(15 * MIN).toISOString() });
    expect(Object.keys(s)).not.toContain("etag");
    expect(Object.keys(s)).not.toContain("last_modified");
  });
});

describe("videos do not persist (S-292) @E2E-457", () => {
  const watch = "https://www.youtube.com/watch?v=aaaaaaaaaaa", short = "https://www.youtube.com/shorts/bbbbbbbbbbb";
  const xml = rss([
    { t: "A recent video", l: watch, d: before(HOUR), desc: "Words about the video" },
    { t: "A recent short", l: short, d: before(11 * HOUR) },
    { t: "A video from yesterday", l: "https://youtu.be/ccccccccccc", d: before(13 * HOUR) },
    { t: "A recent headline", l: "https://o1.example.net/h", d: before(13 * HOUR), desc: "Words about the story" },
    { t: "A headline of last month", l: "https://o1.example.net/m", d: before(30 * 24 * HOUR) },
  ]);

  it("only items inside their window are stored, videos without a snippet, and a deleted video does not come back", async () => {
    const id = await outlet(1, { allow: "snippet" });
    expect(await refreshSource(id, feed(xml), NOW)).toEqual({ added: 3 });
    expect((await rows()).map((r) => [r.title, r.is_video, r.snippet])).toEqual([["A recent headline", 0, "Words about the story"], ["A recent short", 1, null], ["A recent video", 1, null]]);
    expect(await pruneNews(after(2 * HOUR))).toMatchObject({ videos: 1, headlines: 0 }); // the short is now 13 hours old
    expect(await refreshSource(id, feed(xml), after(2 * HOUR))).toEqual({ added: 0 });
    expect((await rows()).map((r) => r.title)).toEqual(["A recent headline", "A recent video"]);
    expect(await pruneNews(after(8 * 24 * HOUR))).toMatchObject({ videos: 1, headlines: 1 });
    expect(await rows()).toEqual([]);
  });

  it("old click counts of deleted items go; a pasted video lasts twelve hours", async () => {
    const a = await admin(), b = await admin();
    const s = await addVideoLink(a.id, { link: watch, title: "Pasted video", channel_name: "Channel TV", lang: "te", permission_note: "Invented permission for a test", permission_date: "2026-11-24", contact: "tv@example.net" }, NOW);
    await enableSource(b.id, s.id, NOW);
    const item = (await watchFor(undefined, 10, NOW)).items[0];
    expect(item).toMatchObject({ title: "Pasted video", youtube: "aaaaaaaaaaa", lang: "te" });
    await countClick("news", item.id, NOW);
    await pruneNews(after(13 * HOUR));
    expect(await rows()).toEqual([]);
    const counts = async () => (await identityDb().get("SELECT COUNT(*) c FROM mhub_counts") as { c: number }).c;
    expect(await counts()).toBe(1);
    await pruneNews(after(8 * 24 * HOUR));
    expect(await counts()).toBe(0);
  });
});

describe("the watch and news reads (S-293) @E2E-458", () => {
  const ago = (min: number) => new Date(Date.now() - min * MIN);
  const video = (id: string, min: number) => ({ t: "Video " + id, l: `https://www.youtube.com/watch?v=${id.repeat(11)}`, d: ago(min) });

  it("/watch: videos of the last 12 hours, newest first, by state, with the progress of the first read", async () => {
    const ap = await outlet(1, { lang: "te", at: ago(1) }), tg = await outlet(2, { state: "TG", at: ago(1) });
    // marked as just tried, so that the reads below do not start a pass of their own
    await identityDb().run("UPDATE mhub_sources SET last_fetch_at = ?", [new Date().toISOString()]);
    const empty = await get("/m/watch?limit=5");
    expect(empty.cache).toBe("no-store");
    expect(empty.json).toEqual({ items: [], window_hours: 12, updated_at: null, sources_pending: 2 });
    const read = new Date();
    await refreshSource(ap, feed(rss([video("a", 30), video("b", 5), video("c", 13 * 60), { t: "Not a video", l: "https://o1.example.net/h", d: ago(1) }])), read);
    expect(await watchFor(undefined)).toMatchObject({ updated_at: read.toISOString(), sources_pending: 1 });
    await refreshSource(tg, feed(rss([video("d", 10), { ...video("b", 5), t: "The same video again" }])), read);
    const all = (await get("/m/watch")).json;
    expect(all.items.map((i: { youtube: string }) => i.youtube[0])).toEqual(["b", "d", "a"]);
    expect(Object.keys(all.items[0])).toEqual(["id", "title", "link", "snippet", "published_at", "outlet_en", "outlet_te", "source_id", "youtube", "lang"]);
    expect(all.sources_pending).toBe(0);
    expect((await get("/m/watch?state=AP")).json.items.map((i: { youtube: string }) => i.youtube[0])).toEqual(["b", "a"]);
    expect((await get("/m/watch?limit=1")).json.items).toHaveLength(1);
    for (const bad of ["0", "201", "x", "1.5"]) expect(await get("/m/watch?limit=" + bad)).toMatchObject({ status: 400, json: { code: "bad_limit" } });
  });

  it("headlines: one copy of a story, at most ten of an outlet and 150 in all; videos=0 leaves the videos out", async () => {
    const insert = { run: (...p: (string | number | null)[]) => identityDb().run("INSERT INTO mhub_news (id,source_id,title,link,published_at,fetched_at) VALUES (?,?,?,?,?,?)", p) };
    const sources: string[] = [];
    for (let n = 1; n <= 17; n++) sources.push(await outlet(n, { at: ago(1) }));
    await identityDb().run("UPDATE mhub_sources SET last_fetch_at = ?, last_ok_at = ?", [ago(0).toISOString(), ago(0).toISOString()]);
    for (const [s, id] of sources.entries()) for (let n = 0; n < 12; n++) await insert.run(`${s}-${n}`, id, `Story ${s}-${n}`, `https://o.example.net/${s}-${n}`, ago(60 + n * 20 + s).toISOString(), ago(1).toISOString());
    await insert.run("same-link", sources[1], "Another title", "https://o.example.net/0-0", ago(30).toISOString(), ago(1).toISOString());
    await insert.run("same-title", sources[2], "  STORY 0-1 ", "https://o.example.net/other", ago(30).toISOString(), ago(1).toISOString());
    await refreshSource(sources[0], feed(rss([video("a", 5)])), new Date());
    const heads = (await get("/m/news?videos=0")).json;
    expect(Object.keys(heads)).toEqual(["items", "digest", "sources", "label"]);
    expect(heads.items).toHaveLength(150);
    expect(heads.items.every((i: { youtube: string | null }) => i.youtube === null)).toBe(true);
    const per = new Map<string, number>();
    for (const i of heads.items) per.set(i.source_id, (per.get(i.source_id) ?? 0) + 1);
    expect(Math.max(...per.values())).toBe(10);
    expect(new Set(heads.items.map((i: { link: string }) => i.link)).size).toBe(150);
    expect(heads.items.filter((i: { title: string }) => i.title.trim().toLowerCase() === "story 0-1")).toHaveLength(1);
    const withVideos = (await get("/m/news")).json;
    expect(withVideos.items).toHaveLength(151);
    expect(withVideos.items[0].youtube).toBe("aaaaaaaaaaa");
  });

  it("top today: one story per outlet, Telugu first, then newest, headlines of the last day only", async () => {
    const story = (n: string, min: number) => feed(rss([{ t: `Story ${n} newest`, l: `https://o.example.net/${n}`, d: before(min * MIN) }, { t: `Story ${n} older`, l: `https://o.example.net/${n}-2`, d: before((min + 1) * MIN) }]));
    const ages = [[1, "en", 10], [2, "en", 20], [3, "te", 300], [4, "hi", 30], [5, "te", 200], [6, "en", 40], [7, "te", 25 * 60]] as const;
    for (const [n, lang, min] of ages) await refreshSource(await outlet(n, { lang }), story(String(n), min), NOW);
    await refreshSource(await outlet(8), feed(rss([video("a", 1)].map((v) => ({ ...v, d: before(MIN) })))), NOW);
    const r = await newsFor(undefined, NOW);
    expect(r.digest.map((i) => i.title)).toEqual(["Story 5 newest", "Story 3 newest", "Story 1 newest", "Story 2 newest", "Story 4 newest"]);
    expect(r.digest[0].lang).toBe("te");
  });

  it("live channels carry their language", async () => {
    process.env.CIVIC_PREVIEW_SOURCES = "1";
    const live = (await get("/m/live")).json;
    expect(live.channels.find((c: { id: string }) => c.id === "cand-live-ntv")).toMatchObject({ lang: "te" });
    expect((await liveChannels()).every((c) => c.lang !== null)).toBe(true);
  });
});
