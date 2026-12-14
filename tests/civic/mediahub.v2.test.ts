import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, grantRoleAsync, migrate, resetDbForTests } from "../../server/civic/core";
import { addSource, disableSource, enableSource, mediaRouter, refreshSource, type Fetcher } from "../../server/civic/mediahub";
import { approveVideo, createVideo, recallVideo, videocastRouter } from "../../server/civic/videocast";
import { etagOf, matches } from "../../server/http/etag";
import { mkPerson } from "./notify/helpers";
import { identityDb } from "../../server/civic/core/asyncBridge";

process.env.MEDIA_VIDEO_HOSTS = "media.example.org,streams.example.org";
let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use("/m", mediaRouter);
  app.use("/v", videocastRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { resetDbForTests(); migrate(); });

async function get(p: string, token?: string, headers: Record<string, string> = {}) {
  const r = await fetch(base + p, { headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...headers } });
  const text = await r.text();
  return { status: r.status, text, json: text ? JSON.parse(text) : null, etag: r.headers.get("etag"), cache: r.headers.get("cache-control") };
}
const admin = async () => { const p = await mkPerson(); await grantRoleAsync("system", p.id, "admin"); return p; };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function video(a: { id: string }, b: { id: string }, n: number, o: { library?: boolean; approve?: boolean; publishAt?: Date; liveAt?: Date } = {}) {
  const r = await createVideo(a.id, { title_en: "Library video " + n, title_te: "వీడియో " + n, credit: "Invented credit", media_url: `https://media.example.org/v${n}.mp4`, library: o.library ?? true, confirm_neutral: true, confirm_rights: true, publish_at: o.publishAt?.toISOString() });
  if (o.approve ?? true) await approveVideo(b.id, r.id, o.liveAt ?? ago(100 - n));
  return r.id;
}

async function walk(path_: string, token: string | undefined, limit: number): Promise<any[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: unknown[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const r = await get(`${path_}${path_.includes("?") ? "&" : "?"}limit=${limit}${cursor ? "&cursor=" + cursor : ""}`, token);
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBeLessThanOrEqual(limit);
    out.push(...r.json.items);
    cursor = r.json.next_cursor;
    if (cursor === null) return out;
  }
  throw new Error("the paging never ended");
}

describe("If-None-Match (S-270) @E2E-375", () => {
  it("matches the tag alone, weak, in a list, or *, and nothing else", () => {
    const tag = etagOf("body");
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
    expect(etagOf("other")).not.toBe(tag);
    for (const h of [tag, "W/" + tag, `"x", ${tag}`, `W/"x",W/${tag}`, "*"]) expect(matches(h, tag), h).toBe(true);
    for (const h of [undefined, "", '"x"', tag.slice(1, -1), `"${tag}"`]) expect(matches(h, tag), String(h)).toBe(false);
  });
});

describe("the video library, v2 (S-270) @E2E-376", () => {
  it("is for signed-in members, like the v1 list, also when the request has a validator", async () => {
    expect((await get("/v/")).status).toBe(401);
    expect(await get("/m/videos")).toMatchObject({ status: 401 });
    expect((await get("/m/videos", undefined, { "if-none-match": "*" })).status).toBe(401);
    expect(await get("/m/videos", (await mkPerson()).token)).toMatchObject({ status: 200, json: { items: [], next_cursor: null } });
  });

  it("lists only approved, started, library videos, with the processing fields present and empty", async () => {
    const a = await admin(), b = await admin(), u = await mkPerson();
    const shown = await video(a, b, 1);
    await video(a, b, 2, { library: false });
    await video(a, b, 3, { approve: false });
    await video(a, b, 4, { publishAt: new Date(Date.now() + 3_600_000), liveAt: new Date() });
    await recallVideo(a.id, await video(a, b, 5), "Withdrawn in a test");
    const r = await get("/m/videos", u.token);
    expect(r.json.items).toEqual([{
      id: shown, kind: "link", title_en: "Library video 1", title_te: "వీడియో 1", source: "Invented credit", live_at: expect.any(String),
      media_url: "https://media.example.org/v1.mp4", media_type: "video", note_en: null, note_te: null, transcript: null,
      poster_url: null, manifest_url: null, renditions: [], duration_ms: null,
    }]);
    expect(r.text).not.toContain(a.id);
    expect(r.text).not.toContain(b.id);
  });

  it("pages newest first, 50 by default, without losing or repeating a video that started at the same time as another", async () => {
    const a = await admin(), b = await admin(), u = await mkPerson();
    const same = ago(10);
    const ids: string[] = [];
    for (let n = 1; n <= 7; n++) ids.push(await video(a, b, n, { liveAt: n <= 4 ? same : ago(10 - n) }));
    const whole = (await get("/m/videos", u.token)).json;
    expect(whole.next_cursor).toBeNull();
    expect(whole.items.map((v: { id: string }) => v.id)).toEqual([ids[6], ids[5], ids[4], ...ids.slice(0, 4).sort().reverse()]);
    for (const limit of [1, 3, 7]) expect(await walk("/m/videos", u.token, limit)).toEqual(whole.items);
    const insert = { run: (...p: (string | number | null)[]) => identityDb().run("INSERT INTO vcast_videos (id,title_en,media_url,kind,credit,status,created_by,created_at,live_at,library) VALUES (?,?,?,'video','c','live',?,?,?,1)", p) };
    for (let n = 0; n < 50; n++) await insert.run("bulk-" + String(n).padStart(2, "0"), "Bulk " + n, "https://media.example.org/b.mp4", a.id, ago(500).toISOString(), ago(500).toISOString());
    const first = (await get("/m/videos", u.token)).json;
    expect(first.items).toHaveLength(50);
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(await walk("/m/videos", u.token, 200)).toHaveLength(57);
  });

  it("refuses a bad limit, cursor or language", async () => {
    const u = await mkPerson();
    expect(await get("/m/videos?limit=201", u.token)).toMatchObject({ status: 400, json: { code: "bad_limit" } });
    expect(await get("/m/videos?cursor=zzz", u.token)).toMatchObject({ status: 400, json: { code: "bad_cursor" } });
    expect(await get("/m/videos?lang=hi", u.token)).toMatchObject({ status: 400, json: { code: "bad_lang" } });
    for (const lang of ["te", "en"]) expect((await get("/m/videos?lang=" + lang, u.token)).status).toBe(200);
  });

  it("carries an ETag, answers 304 while nothing changed, and is not to be stored", async () => {
    const a = await admin(), b = await admin(), u = await mkPerson();
    await video(a, b, 1);
    const first = await get("/m/videos", u.token);
    expect(first.cache).toBe("no-store");
    expect(first.etag).toBe(etagOf(first.text));
    const again = await get("/m/videos", u.token, { "if-none-match": first.etag! });
    expect(again).toMatchObject({ status: 304, text: "", etag: first.etag });
    const second = await video(a, b, 2);
    const changed = await get("/m/videos", u.token, { "if-none-match": first.etag! });
    expect(changed.status).toBe(200);
    expect(changed.etag).not.toBe(first.etag);
    await recallVideo(a.id, second, "Withdrawn in a test");
    expect((await get("/m/videos", u.token, { "if-none-match": changed.etag! })).json.items).toHaveLength(1);
  });

  it("leaves the v1 video list as it was", async () => {
    const a = await admin(), b = await admin(), u = await mkPerson();
    await video(a, b, 1);
    const v1 = (await get("/v/", u.token)).json;
    expect(Object.keys(v1)).toEqual(["items", "corrections"]);
    expect(Object.keys(v1.items[0])).toEqual(["library", "transcript", "id", "title_en", "title_te", "note_en", "note_te", "media_url", "kind", "credit", "live_at"]);
  });
});

const RSS = (items: { l: string; t: string; d: Date }[]) => `<?xml version="1.0"?><rss><channel><title>x</title>${items.map((i) => `<item><title>${i.t}</title><link>${i.l}</link><pubDate>${i.d.toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
const feedOf = (xml: string): Fetcher => async () => ({ ok: true, status: 200, text: async () => xml });

async function outlet(a: { id: string }, b: { id: string }, n: number, state: string) {
  const s = await addSource(a.id, { kind: "news", name_en: "Outlet " + n, site_url: `https://o${n}.example.net/`, feed_url: `https://o${n}.example.net/feed.xml`, allow: "headline", state, permission_note: "Invented permission for a test", permission_date: "2026-11-20", contact: "desk@example.net" });
  await enableSource(b.id, s.id);
  return s.id;
}

describe("the news list, paged (S-270) @E2E-377", () => {
  async function filled() {
    const a = await admin(), b = await admin();
    const ap = await outlet(a, b, 1, "AP"), tg = await outlet(a, b, 2, "TG");
    const same = ago(30);
    await refreshSource(ap, feedOf(RSS([1, 2, 3, 4, 5].map((n) => ({ l: `https://o1.example.net/s${n}`, t: "AP headline " + n, d: n <= 3 ? same : ago(n) })))));
    await refreshSource(tg, feedOf(RSS([{ l: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", t: "TG video", d: ago(2) }, { l: "https://o2.example.net/old", t: "TG older headline", d: ago(3 * 24 * 60) }])));
    return { a, ap, tg };
  }

  it("without limit and cursor the answer is the v1 answer", async () => {
    await filled();
    const v1 = await get("/m/news");
    expect(Object.keys(v1.json)).toEqual(["items", "digest", "sources", "label"]);
    expect(v1.json.items).toHaveLength(7);
    expect(v1.cache).toBe("no-store");
  });

  it("pages every item, headlines and videos together in time order, with the same item shape", async () => {
    await filled();
    const v1 = (await get("/m/news")).json;
    for (const limit of [1, 2, 7, 50]) {
      const all = await walk("/m/news", undefined, limit);
      expect(all.map((i) => i.published_at)).toEqual([...all.map((i) => i.published_at)].sort().reverse());
      const byId = (x: { id: string }, y: { id: string }) => (x.id < y.id ? -1 : 1);
      expect([...all].sort(byId)).toEqual([...v1.items].sort(byId));
    }
    const first = (await get("/m/news?limit=2")).json;
    expect(Object.keys(first)).toEqual(["items", "digest", "sources", "label", "next_cursor"]);
    expect(first.sources).toEqual(v1.sources);
    expect(first.digest).toHaveLength(5);
    expect(first.digest.every((i: { published_at: string }) => i.published_at >= ago(24 * 60).toISOString())).toBe(true);
    expect(await walk("/m/news?state=TG", undefined, 1)).toHaveLength(2);
  });

  it("reaches items past the cap of the single answer, and shows nothing from a source that was switched off", async () => {
    const { a, ap, tg } = await filled();
    const insert = { run: (...p: (string | number | null)[]) => identityDb().run("INSERT INTO mhub_news (id,source_id,title,link,published_at,fetched_at) VALUES (?,?,?,?,?,?)", p) };
    for (let n = 0; n < 160; n++) await insert.run("bulk-" + n, tg, "Bulk " + n, "https://o2.example.net/bulk-" + n, ago(600 + n).toISOString(), ago(1).toISOString());
    expect((await get("/m/news")).json.items).toHaveLength(16); // 5 AP headlines, 10 of the outlet with many, and the video
    expect(await walk("/m/news", undefined, 200)).toHaveLength(167);
    await disableSource(a.id, ap);
    expect((await walk("/m/news", undefined, 200)).every((i) => i.source_id === tg)).toBe(true);
  });

  it("carries an ETag, answers 304 while nothing changed, and a hidden item changes it", async () => {
    await filled();
    const first = await get("/m/news?limit=3");
    expect(first.etag).toBe(etagOf(first.text));
    expect(first.cache).toBe("no-store");
    expect(await get("/m/news?limit=3", undefined, { "if-none-match": first.etag! })).toMatchObject({ status: 304, text: "" });
    await identityDb().run("UPDATE mhub_news SET hidden = 1 WHERE id = ?", [first.json.items[0].id]);
    expect((await get("/m/news?limit=3", undefined, { "if-none-match": first.etag! })).status).toBe(200);
  });

  it("refuses a bad limit and a cursor from another list", async () => {
    await filled();
    const a = await admin(), b = await admin();
    await video(a, b, 1); await video(a, b, 2);
    const cursor = (await get("/m/videos?limit=1", a.token)).json.next_cursor;
    expect(await get("/m/news?cursor=" + cursor)).toMatchObject({ status: 400, json: { code: "bad_cursor" } });
    expect(await get("/m/news?limit=0")).toMatchObject({ status: 400, json: { code: "bad_limit" } });
  });
});
