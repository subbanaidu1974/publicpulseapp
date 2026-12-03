import { describe, it, expect } from "vitest";
import { pickSource, kindOf, clock, isSpeed, youtubeIdOf, buildPlaylist, stepEntry } from "../../src/components/media/playerLogic";

describe("free media player logic (S-227)", () => {
  const S = [{ url: "a", label: "720p", height: 720 }, { url: "b", label: "360p", height: 360 }, { url: "c", label: "1080p", height: 1080 }];
  it("@E2E-220 low data picks the smallest picture, otherwise the largest", () => {
    expect(pickSource(S, true)?.url).toBe("b");
    expect(pickSource(S, false)?.url).toBe("c");
    expect(pickSource([], true)).toBeNull();
  });
  it("@E2E-220 does not change the list it is given", () => {
    const copy = [...S]; pickSource(S, true); expect(S).toEqual(copy);
  });
  it("@E2E-220 kindOf reads the type first, then the file name, and refuses anything else", () => {
    expect(kindOf("x.bin", "audio/mpeg")).toBe("audio");
    expect(kindOf("x.bin", "video/mp4")).toBe("video");
    expect(kindOf("Talk.MP3", "")).toBe("audio");
    expect(kindOf("clip.webm", "")).toBe("video");
    expect(kindOf("notes.pdf", "application/pdf")).toBeNull();
    expect(kindOf("script.exe", "")).toBeNull();
    expect(kindOf("noext", "")).toBeNull();
  });
  it("@E2E-220 clock formats minutes and hours, and survives bad numbers", () => {
    expect(clock(0)).toBe("0:00"); expect(clock(65)).toBe("1:05"); expect(clock(3725)).toBe("1:02:05");
    expect(clock(NaN)).toBe("0:00"); expect(clock(-3)).toBe("0:00"); expect(clock(Infinity)).toBe("0:00");
  });
  it("@E2E-220 only the listed speeds are accepted", () => {
    expect(isSpeed(1.25)).toBe(true); expect(isSpeed(3)).toBe(false); expect(isSpeed(0)).toBe(false);
  });
});

describe("YouTube link player logic (S-240)", () => {
  it("@E2E-231 accepts watch, short, embed, live and youtu.be links; refuses everything else", () => {
    const id = "dQw4w9WgXcQ";
    for (const u of [`https://www.youtube.com/watch?v=${id}&t=10`, `https://youtu.be/${id}?si=x`, `https://m.youtube.com/watch?v=${id}`, `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/embed/${id}`, `https://www.youtube.com/live/${id}`, ` https://www.youtube.com/watch?v=${id} `]) expect(youtubeIdOf(u)).toBe(id);
    for (const u of ["http://www.youtube.com/watch?v=" + id, "https://evil.example.net/watch?v=" + id, "https://www.youtube.com/@channel", "https://www.youtube.com/watch?v=short", "javascript:alert(1)", "not a link", ""]) expect(youtubeIdOf(u)).toBeNull();
  });
});

describe("watch playlist logic (S-243)", () => {
  const e = (key: string, kind: "own" | "youtube" = "own") => ({ key, kind, title: key, by: "x", src: key });
  it("@E2E-237 own videos first, a repeated video listed once, stepping wraps and starts at the ends", () => {
    const list = buildPlaylist([e("own:1"), e("own:2")], [e("yt:a", "youtube"), e("yt:a", "youtube"), e("own:1")]);
    expect(list.map((x) => x.key)).toEqual(["own:1", "own:2", "yt:a"]);
    expect(stepEntry(list, null, 1)?.key).toBe("own:1");
    expect(stepEntry(list, null, -1)?.key).toBe("yt:a");
    expect(stepEntry(list, "yt:a", 1)?.key).toBe("own:1");
    expect(stepEntry(list, "own:1", -1)?.key).toBe("yt:a");
    expect(stepEntry([], null, 1)).toBeNull();
  });
});

describe("youtubeLiveChannelOf (S-282) @E2E-243", () => {
  it("reads a channel id from a channel live address and refuses everything else", async () => {
    const { youtubeLiveChannelOf } = await import("../../src/components/media/playerLogic");
    const id = "UCKwucPzHZ7zCUIf7If-Wo1g";
    expect(youtubeLiveChannelOf(`https://www.youtube.com/channel/${id}/live`)).toBe(id);
    expect(youtubeLiveChannelOf(`https://youtube.com/channel/${id}/live/`)).toBe(id);
    for (const u of [`http://www.youtube.com/channel/${id}/live`, `https://evil.example.net/channel/${id}/live`, `https://www.youtube.com/channel/${id}`, "https://www.youtube.com/channel/UCshort/live", "https://www.youtube.com/@DDnews/live", "nope"]) expect(youtubeLiveChannelOf(u)).toBeNull();
  });
});

import { recentOnly, defaultLive } from "../../src/components/media/playerLogic";
describe("Watch list age filter and default live channel", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const yt = (key: string, at: string | null) => ({ key, kind: "youtube" as const, title: key, by: "x", src: "x", at });
  it("keeps YouTube videos from the last 12 hours, drops older, undated and future-dated ones, and never filters our own", () => {
    const own = { key: "own:1", kind: "own" as const, title: "o", by: "x", src: "x" };
    const out = recentOnly([own, yt("new", "2026-12-02T03:00:00Z"), yt("edge", "2026-12-02T00:00:01Z"), yt("old", "2026-12-01T23:59:59Z"), yt("none", null), yt("bad", "nonsense"), yt("future", "2026-12-03T00:00:00Z")], now);
    expect(out.map((e) => e.key)).toEqual(["own:1", "new", "edge"]);
  });
  it("starts the first playable Telugu channel from the preferred order, else nothing", () => {
    const c = (id: string, ok: boolean | null = null, url: string | null = "https://x") => ({ id, stream_url: url, health_ok: ok });
    expect(defaultLive([c("cand-live-ntv"), c("cand-live-tv9")])?.id).toBe("cand-live-tv9");
    expect(defaultLive([c("cand-live-tv9"), c("cand-live-abn")])?.id).toBe("cand-live-abn");
    expect(defaultLive([c("cand-live-tv9", false), c("cand-live-ntv")])?.id).toBe("cand-live-ntv");
    expect(defaultLive([c("cand-live-tv9", null, null)])).toBeNull();
    expect(defaultLive([c("random-channel")])).toBeNull();
    const channelLive = "https://www.youtube.com/channel/UCPXTXMecYqnRKNdqdVOGSFg/live";
    expect(defaultLive([c("cand-live-tv9", null, channelLive), c("cand-live-ntv", null, "https://www.youtube.com/watch?v=aaaaaaaaaaa")])?.id).toBe("cand-live-ntv"); // an admin-set video link goes first
  });
});

import { latestEntry } from "../../src/components/media/playerLogic";
describe("the video Watch starts with", () => {
  const e = (key: string, at: string | null) => ({ key, kind: "youtube" as const, title: key, by: "x", src: "x", at });
  it("is the most recently posted one, ignoring entries with no valid time", () => {
    expect(latestEntry([e("a", "2026-12-03T01:00:00Z"), e("b", "2026-12-03T05:00:00Z"), e("c", null), e("d", "nonsense")])?.key).toBe("b");
    expect(latestEntry([e("c", null)])).toBeNull();
    expect(latestEntry([])).toBeNull();
  });
});

import { followingEntry, youtubeFinished } from "../../src/components/media/playerLogic";
describe("playing through the Watch list", () => {
  const e = (key: string) => ({ key, kind: "youtube" as const, title: key, by: "x", src: "x" });
  it("goes to the following row and stops at the end", () => {
    const l = [e("a"), e("b")];
    expect(followingEntry(l, "a")?.key).toBe("b");
    expect(followingEntry(l, "b")).toBeNull();
    expect(followingEntry(l, "gone")).toBeNull();
  });
  it("moves on only when the YouTube player says finished or unplayable", () => {
    expect(youtubeFinished('{"event":"onStateChange","info":0}')).toBe(true);
    expect(youtubeFinished('{"event":"infoDelivery","info":{"playerState":0}}')).toBe(true);
    expect(youtubeFinished('{"event":"onError","info":150}')).toBe(true);
    for (const x of ['{"event":"onStateChange","info":1}', '{"event":"infoDelivery","info":{"currentTime":3}}', "not json", "null", undefined]) expect(youtubeFinished(x)).toBe(false);
  });
});
