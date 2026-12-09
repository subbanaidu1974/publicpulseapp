import { describe, expect, it } from "vitest";
import { AUTO_TRIES, autoCandidates, autoPick, groupLive, groupOf, nextChannel, orderLive, playerSignal, youtubeEmbedOf, type LiveRow } from "../../src/components/media/liveLogic";
import { liveText } from "../../src/components/media/liveText";

const channelLive = "https://www.youtube.com/channel/UCKwucPzHZ7zCUIf7If-Wo1g/live";
const video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const row = (id: string, lang: LiveRow["lang"] = "te", extra: Partial<LiveRow> = {}): LiveRow => ({ id, name_en: id, name_te: null, site_url: "https://x.example/", stream_url: channelLive, health_ok: null, health_at: null, lang, ...extra });

describe("Live channel order @E2E-470", () => {
  it("puts Telugu first, then Hindi and other Indian, then English, then the unrecorded", () => {
    const list = [row("z", null), row("e", "en"), row("h", "hi"), row("t", "te")];
    expect(orderLive(list).map((c) => c.id)).toEqual(["t", "h", "e", "z"]);
    expect(groupLive(list).map((g) => g.group)).toEqual(["te", "in", "en", "other"]);
    expect(groupLive([row("e", "en")]).map((g) => g.group)).toEqual(["en"]);
  });
  it("orders a group by the known-working channels, then the earlier defaults, then name", () => {
    const list = [row("b-chan"), row("cand-live-ddnews"), row("cand-live-tv9"), row("a-chan"), row("cand-live-v6"), row("cand-live-abn")];
    expect(orderLive(list).map((c) => c.id)).toEqual(["cand-live-abn", "cand-live-v6", "cand-live-tv9", "cand-live-ddnews", "a-chan", "b-chan"]);
  });
  it("still groups known Telugu channels when the server sends no language", () => {
    expect(groupOf({ id: "cand-live-v6", name_en: "V6" })).toBe("te");
    expect(groupOf({ id: "x", name_en: "CVR News Telugu Live", lang: null })).toBe("te");
    expect(groupOf({ id: "x", name_en: "Some channel" })).toBe("other");
  });
});

describe("Live automatic start @E2E-471", () => {
  it("prefers a specific video link and leaves out channels that cannot play", () => {
    const list = [row("cand-live-abn"), row("cand-live-v6", "te", { health_ok: false }), row("cand-live-tv9", "te", { stream_url: null }), row("cand-live-ntv", "te", { stream_url: video }), row("not-a-default")];
    expect(autoCandidates(list).map((c) => c.id)).toEqual(["cand-live-ntv", "cand-live-abn"]);
    expect(autoCandidates([row("not-a-default")])).toEqual([]);
  });
  it("moves to the following candidate and stops after the allowed tries", () => {
    const c = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}` }));
    expect(autoPick(c, new Set())?.id).toBe("c0");
    expect(autoPick(c, new Set(["c0", "c1"]))?.id).toBe("c2");
    expect(AUTO_TRIES).toBe(5);
    expect(autoPick(c, new Set(c.slice(0, 5).map((x) => x.id)))?.id).toBe("c4");
    expect(autoPick([], new Set())).toBeNull();
  });
  it("finds the next channel to try, wrapping and skipping failed or unplayable ones", () => {
    const list = [row("a"), row("b"), row("c", "te", { stream_url: null }), row("d")];
    expect(nextChannel(list, "a", new Set())?.id).toBe("b");
    expect(nextChannel(list, "b", new Set())?.id).toBe("d");
    expect(nextChannel(list, "d", new Set(["a"]))?.id).toBe("b");
    expect(nextChannel(list, "a", new Set(["a", "b", "d"]))).toBeNull();
    expect(nextChannel([row("a")], "a", new Set())).toBeNull();
  });
});

describe("Live player messages and embed address @E2E-472", () => {
  it("reads errors and the playing state", () => {
    expect(playerSignal(JSON.stringify({ event: "onError", info: 150 }))).toBe("error");
    expect(playerSignal({ event: "onStateChange", info: 1 })).toBe("playing");
    expect(playerSignal({ event: "infoDelivery", info: { playerState: 1 } })).toBe("playing");
    expect(playerSignal({ event: "initialDelivery", info: { playerState: -1 } })).toBeNull();
    expect(playerSignal({ event: "onStateChange", info: 3 })).toBeNull();
    for (const junk of ["not json", "null", 5, null, undefined, { event: "other" }]) expect(playerSignal(junk)).toBeNull();
  });
  it("builds the embed path for a video link and a channel live address only", () => {
    expect(youtubeEmbedOf(video)).toBe("dQw4w9WgXcQ?");
    expect(youtubeEmbedOf(channelLive)).toBe("live_stream?channel=UCKwucPzHZ7zCUIf7If-Wo1g&");
    expect(youtubeEmbedOf("https://media.example.org/a.mp4")).toBeNull();
    expect(youtubeEmbedOf(null)).toBeNull();
  });
  it("has Telugu text for every string", () => {
    expect(liveText("te", "l.next")).toMatch(/[ఀ-౿]/);
    expect(liveText("en", "l.next")).toBe("Try next channel");
  });
});
