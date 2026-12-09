/**
 * Safe outbound reading of feeds (S-289). Addresses come from admins and publishers redirect where they like, so:
 *   - https only (http to this machine for development and tests, see allowLocal), and no login in the address;
 *   - private, loopback, link-local and other non-public addresses are refused. The check runs inside the connection's own DNS lookup, so the
 *     address that was checked is the address that is connected to. Every redirect is checked again;
 *   - the caller's signal is one deadline for the whole exchange, redirects and body included;
 *   - at most maxBytes of the DECOMPRESSED body is kept, then the connection is dropped;
 *   - audio and video are refused before the body is read (we never take a stream or a media file).
 * Error messages are short and carry no address, so they can be stored in last_error. node:http and node:https only.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { isProductionEnv } from "../guards";

export interface FeedResponse { ok: boolean; status: number; text: () => Promise<string>; headers?: { get(name: string): string | null }; truncated?: boolean }
export type Fetcher = (url: string, init: { method?: string; signal: AbortSignal; headers?: Record<string, string> }) => Promise<FeedResponse>;
export const MAX_FEED_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "PeoplePulse-feed-reader";
const MEDIA_TYPE = /^(audio\/|video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml))/;

/* ---------------- addresses ---------------- */

const blocked4 = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked4.addSubnet(addr, bits, "ipv4");

// IPv6 is the other way round: only global unicast (2000::/3) is public. That leaves out ::, ::1, IPv4-mapped, NAT64, ULA, link-local and multicast.
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new net.BlockList(); // inside 2000::/3: Teredo and 6to4 carry an IPv4 address; the rest is not routed
for (const [addr, bits] of [["2001::", 32], ["2001:2::", 48], ["2001:10::", 28], ["2001:db8::", 32], ["2002::", 16]] as const) blocked6.addSubnet(addr, bits, "ipv6");

/** True for anything that is not a public address, and for text that is not an IP address at all. */
export function isBlockedAddress(ip: string): boolean {
  const addr = ip.split("%")[0];
  const family = net.isIP(addr);
  if (family === 4) return blocked4.check(addr, "ipv4");
  if (family === 6) return !global6.check(addr, "ipv6") || blocked6.check(addr, "ipv6");
  return true;
}

const loopback = new net.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
const loopback6 = new net.BlockList();
loopback6.addAddress("::1", "ipv6");
const isLoopback = (ip: string): boolean => (net.isIP(ip) === 4 ? loopback.check(ip, "ipv4") : net.isIP(ip) === 6 && loopback6.check(ip, "ipv6"));

/** An Error made here: its message is safe to show and to store. */
class FetchRefused extends Error {}

/** http reaches only this machine, and only with allowLocal; https reaches public addresses, plus this machine with allowLocal. */
function addressAllowed(ip: string, secure: boolean, local: boolean): boolean {
  if (local && isLoopback(ip)) return true;
  return secure && !isBlockedAddress(ip);
}
const refusedAddress = (): FetchRefused => new FetchRefused("refused: private, local or insecure address");

function defaultAllowLocal(): boolean {
  return !isProductionEnv() && (process.env.NODE_ENV === "test" || process.env.CIVIC_FEED_ALLOW_LOCAL === "1");
}

/* ---------------- one hop ---------------- */

interface Hop { status: number; headers: http.IncomingHttpHeaders; body: Buffer; truncated: boolean }
interface HopOptions { method: string; headers: Record<string, string>; signal: AbortSignal; maxBytes: number; local: boolean; lookup: typeof dns.lookup }

const abortError = (signal: AbortSignal): FetchRefused => new FetchRefused((signal.reason as Error | undefined)?.name === "TimeoutError" ? "timed out" : "request cancelled");

function decompressor(encoding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  if (!encoding || encoding === "identity") return null;
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  throw new FetchRefused("unsupported compression");
}

function checkTarget(u: URL, local: boolean): string {
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new FetchRefused("refused: only https addresses are read");
  if (u.username || u.password) throw new FetchRefused("refused: the address contains a login");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  // an IP address written in the URL never goes through lookup, so it is checked here
  if (net.isIP(host) && !addressAllowed(host, u.protocol === "https:", local)) throw refusedAddress();
  return host;
}

function requestOnce(u: URL, o: HopOptions): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    if (o.signal.aborted) return reject(abortError(o.signal));
    const host = checkTarget(u, o.local);
    const secure = u.protocol === "https:";

    const lookup = (hostname: string, options: dns.LookupOptions, callback: (err: Error | null, address?: string | dns.LookupAddress[], family?: number) => void) => {
      o.lookup(hostname, { ...options, all: true }, (err, found) => {
        if (err) return callback(err);
        const list: dns.LookupAddress[] = Array.isArray(found) ? found : [{ address: String(found), family: net.isIP(String(found)) }];
        // one bad address refuses the name: which of them gets connected to is not ours to choose
        if (!list.length || !list.every((a) => addressAllowed(a.address, secure, o.local))) return callback(refusedAddress());
        if (options.all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
      });
    };

    let done = false;
    let req: http.ClientRequest | null = null;
    let unzip: Readable | null = null;
    const finish = (error: Error | null, hop?: Hop) => {
      if (done) return;
      done = true;
      o.signal.removeEventListener("abort", onAbort);
      req?.destroy();
      unzip?.destroy();
      if (error) reject(error);
      else resolve(hop!);
    };
    const onAbort = () => finish(abortError(o.signal));
    const failed = (e: NodeJS.ErrnoException) => finish(e instanceof FetchRefused ? e : new FetchRefused(`could not reach the source (${String(e.code ?? "network error").slice(0, 60)})`));
    o.signal.addEventListener("abort", onAbort, { once: true });

    const onResponse = (res: http.IncomingMessage) => {
      const status = res.statusCode ?? 0;
      const answer = (body: Buffer, truncated: boolean) => finish(null, { status, headers: res.headers, body, truncated });
      res.on("error", () => finish(new FetchRefused("the connection was cut off")));
      // redirects, errors and HEAD have no body we want
      if (o.method === "HEAD" || status < 200 || status >= 300) return answer(Buffer.alloc(0), false);
      const type = String(res.headers["content-type"] ?? "").trim().toLowerCase();
      if (MEDIA_TYPE.test(type)) return finish(new FetchRefused("refused: audio or video content"));

      let source: Readable = res;
      try {
        const z = decompressor(String(res.headers["content-encoding"] ?? "").trim().toLowerCase());
        if (z) {
          z.on("error", () => finish(new FetchRefused("could not decompress the answer")));
          unzip = z;
          source = res.pipe(z);
        }
      } catch (e) {
        return finish(e as Error);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      source.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        chunks.push(chunk);
        if (size > o.maxBytes) answer(Buffer.concat(chunks).subarray(0, o.maxBytes), true);
      });
      source.on("end", () => answer(Buffer.concat(chunks), false));
      res.on("aborted", () => finish(new FetchRefused("the connection was cut off")));
    };

    try {
      // agent: false, so a pooled connection that skipped our lookup can never be reused
      req = (secure ? https : http).request({ protocol: u.protocol, hostname: host, port: u.port || undefined, path: u.pathname + u.search, method: o.method, headers: o.headers, agent: false, lookup: lookup as unknown as net.LookupFunction }, onResponse);
      req.on("error", failed);
      req.end();
    } catch (e) {
      failed(e as NodeJS.ErrnoException);
    }
  });
}

/* ---------------- the fetcher ---------------- */

export function createSafeFetcher(opts: { maxBytes?: number; maxRedirects?: number; allowLocal?: () => boolean; lookup?: typeof import("node:dns").lookup } = {}): Fetcher {
  const maxBytes = opts.maxBytes ?? MAX_FEED_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const allowLocal = opts.allowLocal ?? defaultAllowLocal;
  return async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") throw new FetchRefused("refused: only GET and HEAD");
    const headers: Record<string, string> = { "user-agent": USER_AGENT, accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8", "accept-encoding": "gzip, deflate, br" };
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
    const local = allowLocal();
    const parse = (raw: string, base?: URL): URL => {
      try { return new URL(raw, base); } catch { throw new FetchRefused("refused: not a valid web address"); }
    };
    let u = parse(url);
    for (let redirects = 0; ; redirects++) {
      const hop = await requestOnce(u, { method, headers, signal: init.signal, maxBytes, local, lookup: opts.lookup ?? dns.lookup });
      const location = hop.headers.location;
      if ([301, 302, 303, 307, 308].includes(hop.status) && location) {
        if (redirects >= maxRedirects) throw new FetchRefused("too many redirects");
        u = parse(location, u);
        continue;
      }
      const { body } = hop;
      return {
        ok: hop.status >= 200 && hop.status < 300,
        status: hop.status,
        truncated: hop.truncated,
        headers: { get: (name: string) => { const v = hop.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v; } },
        text: async () => new TextDecoder().decode(body),
      };
    }
  };
}

export const safeFetch: Fetcher = createSafeFetcher();
