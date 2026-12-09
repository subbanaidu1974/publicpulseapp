import { describe, it, expect } from "vitest";
import { MEDIA_SECTIONS, RETRY_FOR_MS, WATCH_PAGE, filterByLang, headlinesOnly, mediaHash, parseMediaHash, retrySoon, rowsToDraw } from "../../src/components/media/playerLogic";

describe("News language choice and headlines only (S-294)", () => {
  const items: { id: string; lang?: string | null; youtube: string | null }[] = [
    { id: "a", lang: "te", youtube: null }, { id: "b", lang: "en", youtube: null }, { id: "c", lang: "hi", youtube: null }, { id: "d", lang: null, youtube: null }, { id: "e", youtube: "dQw4w9WgXcQ" },
  ];
  it("@E2E-465 All keeps everything; Telugu and English keep only items marked so", () => {
    expect(filterByLang(items, "all")).toHaveLength(5);
    expect(filterByLang(items, "te").map((i) => i.id)).toEqual(["a"]);
    expect(filterByLang(items, "en").map((i) => i.id)).toEqual(["b"]);
  });
  it("@E2E-465 a video is not a headline", () => {
    expect(headlinesOnly(items).map((i) => i.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("Watch paging and retry (S-295)", () => {
  const list = Array.from({ length: 95 }, (_, i) => ({ key: `k${i}` }));
  it("@E2E-466 draws one page at a time and always includes the row in the stage", () => {
    expect(rowsToDraw(list, null, WATCH_PAGE)).toBe(30);
    expect(rowsToDraw(list, "k29", 30)).toBe(30);
    expect(rowsToDraw(list, "k30", 30)).toBe(60);
    expect(rowsToDraw(list, "k94", 30)).toBe(95);
    expect(rowsToDraw(list, "gone", 60)).toBe(60);
    expect(rowsToDraw(list.slice(0, 4), null, 30)).toBe(4);
  });
  it("@E2E-467 asks again only while the list is empty, feeds are unread and two minutes have not passed", () => {
    expect(retrySoon(true, true, 0)).toBe(true);
    expect(retrySoon(true, true, RETRY_FOR_MS)).toBe(false);
    expect(retrySoon(false, true, 0)).toBe(false);
    expect(retrySoon(true, false, 0)).toBe(false);
  });
});

describe("Media addresses (S-296)", () => {
  it("@E2E-468 reads the four sections and writes them back", () => {
    expect(parseMediaHash("#/media")).toBe("news");
    expect(parseMediaHash("#/media/")).toBe("news");
    for (const s of MEDIA_SECTIONS) expect(parseMediaHash(mediaHash(s))).toBe(s);
    expect(mediaHash("watch")).toBe("#/media/watch");
  });
  it("@E2E-468 leaves the media admin screen and other addresses alone", () => {
    for (const h of ["", "#", "#/media-admin", "#/media/nope", "#/media/live/x", "#/mediawatch", "#/map/TG"]) expect(parseMediaHash(h)).toBeNull();
  });
});
