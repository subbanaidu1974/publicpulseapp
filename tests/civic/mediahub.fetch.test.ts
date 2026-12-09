/** S-289: safe feed fetching. Everything here talks to a server on this machine; nothing outside is contacted. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { MAX_FEED_BYTES, createSafeFetcher, isBlockedAddress, safeFetch } from "../../server/civic/mediahub/safeFetch";

const FEED = "<rss><channel><item><title>Local story</title></item></channel></rss>";
let server: http.Server;
let port = 0;
let base = "";
const seen: { url: string; method: string; headers: http.IncomingHttpHeaders }[] = [];
let closedEarly = 0;

beforeAll(async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(40_000_000, "a"));
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers });
    res.on("close", () => { if (!res.writableFinished) closedEarly++; });
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, headers: Record<string, string>, body: string | Buffer = "") => { res.writeHead(status, headers); res.end(body); };
    switch (url.pathname) {
      case "/feed": return send(200, { "content-type": "application/rss+xml", etag: "\"v1\"" }, FEED);
      case "/bom": return send(200, { "content-type": "text/xml" }, "﻿" + FEED);
      case "/gzip": return send(200, { "content-encoding": "gzip" }, zlib.gzipSync(FEED));
      case "/deflate": return send(200, { "content-encoding": "deflate" }, zlib.deflateSync(FEED));
      case "/br": return send(200, { "content-encoding": "br" }, zlib.brotliCompressSync(FEED));
      case "/badgzip": return send(200, { "content-encoding": "gzip" }, "this is not gzip");
      case "/compress": return send(200, { "content-encoding": "compress" }, "x");
      case "/bomb": return send(200, { "content-encoding": "gzip" }, bomb);
      case "/exact": return send(200, {}, "a".repeat(1000));
      case "/huge": {
        res.writeHead(200, { "content-type": "text/xml" });
        const chunk = "é".repeat(8000);
        const pump = () => { if (!res.destroyed) res.write(chunk, () => setImmediate(pump)); };
        return pump(); // never ends: only the cap stops it
      }
      case "/slow": return; // no answer at all
      case "/slowbody": res.writeHead(200); res.write("<rss>"); return; // headers, then silence
      case "/cut": res.writeHead(200, { "content-length": "5000" }); res.write("<rss>"); setTimeout(() => res.destroy(), 20); return;
      case "/video": res.writeHead(200, { "content-type": "video/mp4" }); res.write("x"); return;
      case "/hls": return send(200, { "content-type": "application/vnd.apple.mpegurl" }, "#EXTM3U");
      case "/type": return send(200, { "content-type": url.searchParams.get("t") ?? "" }, "x");
      case "/loop": return send(302, { location: "/loop" });
      case "/hop": { const n = Number(url.searchParams.get("n")); return send(301, { location: n > 1 ? `/hop?n=${n - 1}` : "/feed" }); }
      case "/to": return send(307, { location: url.searchParams.get("u") ?? "" });
      case "/noloc": return send(302, {});
      case "/304": return send(304, {});
      case "/429": return send(429, { "retry-after": "120" }, "slow down");
      default: return send(404, {}, "no");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
afterEach(() => { seen.length = 0; vi.unstubAllEnvs(); });

const local = createSafeFetcher({ allowLocal: () => true });
const wait = (ms = 8000) => ({ signal: AbortSignal.timeout(ms) });
/** A resolver that answers from a table instead of DNS. */
const resolveTo = (...ips: string[]) => ((_host: string, _opts: unknown, cb: (e: Error | null, a: dns.LookupAddress[]) => void) => cb(null, ips.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))) as unknown as typeof dns.lookup;

describe("@E2E-450 which addresses a feed may be read from", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.255",
    "224.0.0.1", "239.255.255.255", "255.255.255.255", "198.18.0.1", "192.0.0.8",
    "::", "::1", "fe80::1", "fe80::1%eth0", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::1", "2001:db8::1",
    "localhost", "", "not-an-address",
  ])("refuses %j", (ip) => { expect(isBlockedAddress(ip)).toBe(true); });

  it.each(["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.169.0.1", "223.255.255.255", "2606:4700:4700::1111", "2404:6800:4009::200e"])("allows %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it("refuses other schemes, plain http, a login in the address and a broken address", async () => {
    const strict = createSafeFetcher({ allowLocal: () => false });
    await expect(strict("http://feeds.example.net/f", wait())).rejects.toThrow("only https");
    await expect(strict("file:///etc/passwd", wait())).rejects.toThrow("only https");
    await expect(local("ftp://127.0.0.1/f", wait())).rejects.toThrow("only https");
    await expect(strict("https://user:secret@feeds.example.net/f", wait())).rejects.toThrow("contains a login");
    await expect(strict("nonsense", wait())).rejects.toThrow("not a valid web address");
    await expect(local(base + "/feed", { method: "POST", ...wait() })).rejects.toThrow("only GET and HEAD");
  });

  it("refuses an IP address written in the URL, in every spelling", async () => {
    const strict = createSafeFetcher({ allowLocal: () => false });
    for (const u of [`https://127.0.0.1:${port}/feed`, "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://10.1.2.3/", "https://169.254.169.254/latest/meta-data/"]) {
      await expect(strict(u, wait())).rejects.toThrow("refused: private, local or insecure address");
    }
    expect(seen).toHaveLength(0);
  });

  it("checks what a name resolves to, and one private answer refuses the name", async () => {
    for (const ips of [["10.0.0.5"], ["8.8.8.8", "192.168.0.1"], ["fd00::1"], ["127.0.0.1"]]) {
      const f = createSafeFetcher({ allowLocal: () => false, lookup: resolveTo(...ips) });
      await expect(f(`https://feeds.example.net:${port}/feed`, wait())).rejects.toThrow("refused: private, local or insecure address");
    }
    expect(seen).toHaveLength(0);
  });

  it("connects to the address the check saw, keeping the host name", async () => {
    const f = createSafeFetcher({ allowLocal: () => true, lookup: resolveTo("127.0.0.1") });
    const r = await f(`http://feeds.invalid:${port}/feed`, wait());
    expect(await r.text()).toBe(FEED);
    expect(seen[0].headers.host).toBe(`feeds.invalid:${port}`);
  });

  it("allowLocal opens this machine only: no other private range, and no plain http to the outside", async () => {
    await expect(local("http://10.0.0.1/feed", wait())).rejects.toThrow("refused");
    await expect(local("https://192.168.1.1/feed", wait())).rejects.toThrow("refused");
    const f = createSafeFetcher({ allowLocal: () => true, lookup: resolveTo("8.8.8.8") });
    await expect(f("http://feeds.example.net/feed", wait())).rejects.toThrow("refused: private, local or insecure address");
  });

  it("the default fetcher reads this machine in tests and never in production", async () => {
    expect((await safeFetch(base + "/feed", wait())).status).toBe(200);
    vi.stubEnv("CIVIC_ENV", "production");
    vi.stubEnv("CIVIC_FEED_ALLOW_LOCAL", "1");
    await expect(safeFetch(base + "/feed", wait())).rejects.toThrow("only https");
    await expect(safeFetch(`https://localhost:${port}/feed`, wait())).rejects.toThrow("refused: private, local or insecure address");
  });

  it("outside tests the setting decides", async () => {
    vi.stubEnv("NODE_ENV", "staging");
    vi.stubEnv("CIVIC_FEED_ALLOW_LOCAL", "");
    await expect(safeFetch(base + "/feed", wait())).rejects.toThrow("only https");
    vi.stubEnv("CIVIC_FEED_ALLOW_LOCAL", "1");
    expect((await safeFetch(base + "/feed", wait())).ok).toBe(true);
  });
});

describe("@E2E-451 redirects", () => {
  it("follows up to three, and no more", async () => {
    const r = await local(base + "/hop?n=3", wait());
    expect(await r.text()).toBe(FEED);
    await expect(local(base + "/hop?n=4", wait())).rejects.toThrow("too many redirects");
  });

  it("stops a redirect loop after the first request and three hops", async () => {
    await expect(local(base + "/loop", wait())).rejects.toThrow("too many redirects");
    expect(seen).toHaveLength(4);
  });

  it("checks every hop: a redirect to a private address or another scheme is refused", async () => {
    for (const to of ["http://10.0.0.1/", "https://169.254.169.254/latest/", "https://[fd00::1]/", "file:///etc/passwd", "https://a:b@feeds.example.net/"]) {
      await expect(local(`${base}/to?u=${encodeURIComponent(to)}`, wait())).rejects.toThrow(/^refused/);
    }
    const f = createSafeFetcher({ allowLocal: () => true, lookup: resolveTo("192.168.0.9") });
    await expect(f(`${base}/to?u=${encodeURIComponent("https://intranet.example.net/")}`, wait())).rejects.toThrow("refused: private");
  });

  it("a redirect without a target is just that status", async () => {
    expect(await local(base + "/noloc", wait())).toMatchObject({ ok: false, status: 302 });
  });
});

describe("@E2E-452 size, time and content limits", () => {
  it("cuts an endless body at the cap, in bytes, and drops the connection", async () => {
    const before = closedEarly;
    const r = await local(base + "/huge", wait());
    const body = await r.text();
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(body)).toBe(MAX_FEED_BYTES);
    expect(body.length).toBe(MAX_FEED_BYTES / 2);
    await vi.waitFor(() => expect(closedEarly).toBeGreaterThan(before));
  });

  it("counts the cap after decompression", async () => {
    const r = await local(base + "/bomb", wait());
    expect((await r.text()).length).toBe(MAX_FEED_BYTES);
    expect(r.truncated).toBe(true);
  });

  it("a body of exactly the cap is whole", async () => {
    const f = createSafeFetcher({ allowLocal: () => true, maxBytes: 1000 });
    const r = await f(base + "/exact", wait());
    expect(r.truncated).toBe(false);
    expect((await r.text()).length).toBe(1000);
    const small = await createSafeFetcher({ allowLocal: () => true, maxBytes: 999 })(base + "/exact", wait());
    expect(small.truncated).toBe(true);
  });

  it("one deadline covers the headers, the body and the redirects", async () => {
    await expect(local(base + "/slow", wait(150))).rejects.toThrow("timed out");
    await expect(local(base + "/slowbody", wait(150))).rejects.toThrow("timed out");
    await expect(local(`${base}/to?u=/slow`, wait(150))).rejects.toThrow("timed out");
    await expect(local(base + "/feed", { signal: AbortSignal.abort() })).rejects.toThrow("request cancelled");
  });

  it.each(["video/mp4", "audio/mpeg", "Audio/AAC; rate=1", "application/vnd.apple.mpegurl", "application/x-mpegURL", "application/dash+xml"])("refuses %s unread", async (t) => {
    await expect(local(`${base}/type?t=${encodeURIComponent(t)}`, wait())).rejects.toThrow("refused: audio or video content");
  });

  it("refuses a stream that is still being sent", async () => {
    await expect(local(base + "/video", wait(2000))).rejects.toThrow("refused: audio or video content");
  });

  it("HEAD reads no body, so a stream address can be checked", async () => {
    const r = await local(base + "/hls", { method: "HEAD", ...wait() });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(await r.text()).toBe("");
    expect(seen[0].method).toBe("HEAD");
  });
});

describe("@E2E-453 ordinary answers", () => {
  it.each(["/feed", "/bom", "/gzip", "/deflate", "/br"])("reads %s", async (p) => {
    const r = await local(base + p, wait());
    expect(r).toMatchObject({ ok: true, status: 200, truncated: false });
    expect(await r.text()).toBe(FEED);
  });

  it("names itself plainly, asks for compression and passes the caller's headers on", async () => {
    const r = await local(base + "/feed", { headers: { "If-None-Match": "\"v0\"" }, ...wait() });
    expect(r.headers?.get("ETag")).toBe("\"v1\"");
    expect(r.headers?.get("last-modified")).toBeNull();
    expect(seen[0].headers["user-agent"]).toBe("PeoplePulse-feed-reader");
    expect(seen[0].headers["accept-encoding"]).toBe("gzip, deflate, br");
    expect(seen[0].headers["if-none-match"]).toBe("\"v0\"");
  });

  it("304, 429 and 404 resolve with their status", async () => {
    expect(await local(base + "/304", wait())).toMatchObject({ ok: false, status: 304 });
    const busy = await local(base + "/429", wait());
    expect(busy).toMatchObject({ ok: false, status: 429 });
    expect(busy.headers?.get("retry-after")).toBe("120");
    expect(await busy.text()).toBe("");
    expect(await local(base + "/missing", wait())).toMatchObject({ ok: false, status: 404 });
  });

  it("failures give a short message without the address", async () => {
    await expect(local(base + "/badgzip", wait())).rejects.toThrow("could not decompress the answer");
    await expect(local(base + "/compress", wait())).rejects.toThrow("unsupported compression");
    await expect(local(base + "/cut", wait())).rejects.toThrow("the connection was cut off");
    // https against a plain http server: the TLS handshake fails
    await expect(local(`https://127.0.0.1:${port}/feed`, wait())).rejects.toThrow(/^could not reach the source \([^)]+\)$/);
    await expect(local("http://127.0.0.1:1/feed", wait())).rejects.toThrow("could not reach the source (ECONNREFUSED)");
    await expect(local(base + "/feed", { headers: { "x-bad": "a\nb" }, ...wait() })).rejects.toThrow("could not reach the source (ERR_INVALID_CHAR)");
    const broken = ((_h: string, _o: unknown, cb: (e: Error) => void) => cb(Object.assign(new Error("no such host"), { code: "ENOTFOUND" }))) as unknown as typeof dns.lookup;
    await expect(createSafeFetcher({ lookup: broken })("https://gone.example.net/", wait())).rejects.toThrow("could not reach the source (ENOTFOUND)");
  });
});
