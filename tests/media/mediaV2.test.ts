/** S-307: the Watch and News tabs on the v2 lists. Pure helpers and the client's validator memory; every item here is invented. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetKept, mediaV2, type VideoV2 } from "../../src/api/mediaV2";
import { appendUnique, cleanRenditions, headlinePage, libraryEntry, safeUrl } from "../../src/components/media/mediaV2Logic";

const item = (id: string, over: Record<string, unknown> = {}) => ({ id, title: `Story ${id}`, link: `https://publisher.example.org/${id}`, snippet: null, published_at: "2026-11-28T10:00:00.000Z", outlet_en: "Sample Daily", outlet_te: null, source_id: "s1", youtube: null, ...over });
const video = (id: string, over: Partial<VideoV2> = {}): VideoV2 => ({ id, kind: "link", title_en: `Video ${id}`, title_te: null, source: "Sample credit", live_at: "2026-11-28T10:00:00.000Z", media_url: `https://media.example.org/${id}.mp4`, media_type: "video", note_en: null, note_te: null, transcript: null, poster_url: null, manifest_url: null, renditions: [], duration_ms: null, ...over });

describe("@E2E-572 load more by cursor lists no item twice", () => {
  it("appendUnique keeps the order and drops an item read twice", () => {
    const a = [item("1"), item("2")], b = [item("2"), item("3")];
    expect(appendUnique(a, b).map((x) => x.id)).toEqual(["1", "2", "3"]);
    expect(appendUnique(a, [])).toEqual(a);
    expect(appendUnique([], [item("9"), item("9")]).length).toBe(1);
  });
  it("headlines keep out the videos", () => {
    expect(headlinePage([item("1"), item("2", { youtube: "dQw4w9WgXcQ" })]).map((x) => x.id)).toEqual(["1"]);
  });
  it("the client passes the cursor of the page before and asks for the page size", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => { urls.push(u); return new Response(JSON.stringify({ items: [], digest: [], sources: [], next_cursor: null }), { status: 200, headers: { etag: `"e${urls.length}"` } }); });
    forgetKept();
    await mediaV2.news({ state: "AP", limit: 30 });
    await mediaV2.news({ state: "AP", limit: 30, cursor: "abc_-9" });
    await mediaV2.videos({ cursor: "x y" });
    expect(urls).toEqual(["/api/v1/civic/media/news?limit=30&state=AP", "/api/v1/civic/media/news?limit=30&cursor=abc_-9&state=AP", "/api/v1/civic/media/videos?limit=20&cursor=x%20y"]);
  });
});

describe("@E2E-573 a revisit is answered 304 and the kept copy is used", () => {
  beforeEach(() => forgetKept());
  afterEach(() => vi.unstubAllGlobals());
  it("the first read has no validator; the second sends the ETag and takes the kept body on 304", async () => {
    const seen: (string | undefined)[] = [];
    const body = { items: [item("1")], digest: [], sources: [], next_cursor: "c1" };
    vi.stubGlobal("fetch", async (_u: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers["if-none-match"]);
      return init.headers["if-none-match"] === '"tag1"' ? new Response(null, { status: 304 }) : new Response(JSON.stringify(body), { status: 200, headers: { etag: '"tag1"' } });
    });
    const a = await mediaV2.news({ limit: 30 });
    const b = await mediaV2.news({ limit: 30 });
    expect(seen).toEqual([undefined, '"tag1"']);
    expect(a.revalidated).toBe(false);
    expect(b.revalidated).toBe(true);
    expect(b.body).toEqual(body);
  });
  it("a changed list (200 with a new tag) replaces the kept copy, and each address keeps its own", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async (u: string) => {
      n++;
      return new Response(JSON.stringify({ items: [item(`${u}#${n}`)], digest: [], sources: [], next_cursor: null }), { status: 200, headers: { etag: `"v${n}"` } });
    });
    await mediaV2.news({ limit: 30 });
    await mediaV2.news({ limit: 30, cursor: "c" });
    const third = await mediaV2.news({ limit: 30 });
    expect(third.revalidated).toBe(false);
    expect(third.body.items[0].id).toContain("#3");
  });
  it("an answer without an ETag is not kept, and an error is raised with its status", async () => {
    const seen: (string | undefined)[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: { headers: Record<string, string> }) => { seen.push(init.headers["if-none-match"]); return new Response("{}", { status: 200 }); });
    await mediaV2.videos(); await mediaV2.videos();
    expect(seen).toEqual([undefined, undefined]);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: "bad_cursor", message: "start again" } }), { status: 400 }));
    await expect(mediaV2.news({ cursor: "zzz" })).rejects.toMatchObject({ status: 400, code: "bad_cursor" });
    vi.stubGlobal("fetch", async () => { throw new TypeError("offline"); });
    await expect(mediaV2.news()).rejects.toMatchObject({ status: 0 });
  });
});

describe("@E2E-574 a missing poster or rendition is left out without an error", () => {
  it("addresses are checked: only http(s) or a path on this site", () => {
    for (const u of ["https://media.example.org/p.jpg", "http://localhost/p.jpg", "/media/p.jpg"]) expect(safeUrl(u), u).toBe(u);
    for (const u of ["", "  ", null, undefined, 5, "javascript:alert(1)", "data:text/html,x", "//evil.example/p.jpg", "not a url"]) expect(safeUrl(u), String(u)).toBeNull();
  });
  it("renditions: bad, empty or missing lists give nothing; good ones keep their type and height", () => {
    expect(cleanRenditions(undefined)).toEqual([]);
    expect(cleanRenditions(null)).toEqual([]);
    expect(cleanRenditions("x")).toEqual([]);
    expect(cleanRenditions([null, {}, { url: "javascript:x" }, { url: "" }])).toEqual([]);
    expect(cleanRenditions([{ url: "https://media.example.org/360.mp4", type: "video/mp4", height: 360 }, { url: "/r/720.mp4", type: "bad type", height: -1 }]))
      .toEqual([{ url: "https://media.example.org/360.mp4", type: "video/mp4", height: 360 }, { url: "/r/720.mp4" }]);
  });
  it("a library video with no poster, manifest or renditions is a plain row; with them they are carried", () => {
    const when = (s: string) => s;
    const plain = libraryEntry(video("a"), "en", when);
    expect(plain).toMatchObject({ key: "own:a", kind: "own", src: "https://media.example.org/a.mp4", by: "Sample credit" });
    expect("poster" in plain || "hls" in plain || "renditions" in plain).toBe(false);
    const rich = libraryEntry(video("b", { poster_url: "https://media.example.org/b.jpg", manifest_url: "https://media.example.org/b.m3u8", renditions: [{ url: "https://media.example.org/b360.mp4", type: "video/mp4", height: 360 }] }), "en", when);
    expect(rich).toMatchObject({ poster: "https://media.example.org/b.jpg", hls: "https://media.example.org/b.m3u8", renditions: [{ url: "https://media.example.org/b360.mp4", type: "video/mp4", height: 360 }] });
    const bad = libraryEntry(video("c", { poster_url: "javascript:1", manifest_url: "data:x", renditions: [{ url: "javascript:1" }] }), "en", when);
    expect("poster" in bad || "hls" in bad || "renditions" in bad).toBe(false);
  });
  it("the Telugu title and note are used when there are some", () => {
    const e = libraryEntry(video("t", { title_te: "తెలుగు శీర్షిక", note_te: "గమనిక", note_en: "note" }), "te", (s) => s);
    expect(e.title).toBe("తెలుగు శీర్షిక"); expect(e.note).toBe("గమనిక");
    expect(libraryEntry(video("t2", { title_te: null }), "te", (s) => s).title).toBe("Video t2");
  });
});

describe("captions on a library video (S-270) @E2E-440", () => {
  const item = { id: "v1", kind: "link" as const, title_en: "T", title_te: null, source: "S", live_at: "2026-01-01T00:00:00Z", media_url: "/a", media_type: "video" as const, note_en: null, note_te: null, transcript: null, poster_url: null, manifest_url: null, renditions: [], duration_ms: null };
  it("are passed to the player, and only those with a usable address", () => {
    expect(libraryEntry(item, "en", String)).not.toHaveProperty("captions");
    const captions = [{ lang: "en" as const, url: "/api/v1/civic/media/play/t/v1/captions-en.vtt" }, { lang: "te" as const, url: "javascript:x" }];
    expect(libraryEntry({ ...item, captions }, "en", String).captions).toEqual([captions[0]]);
  });
});
