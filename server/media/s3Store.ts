/**
 * The real S3-compatible object store (S-258, owner decision S-257: Google Cloud Storage in its S3-compatible "interoperability" mode, a private
 * bucket for users' photos). It implements `ObjectStore` with `kind: "s3"` and uses only the S3 operations the design allows: put, get, head,
 * delete, list (v2) and presigned put and get. Requests are signed with AWS Signature Version 4 using Node's crypto and `fetch`, so no SDK
 * package is added; the same adapter works against any S3-compatible endpoint (AWS S3, MinIO, R2) by changing MEDIA_S3_ENDPOINT.
 *
 * STATUS: tested against a local fake endpoint and the published SigV4 test vector (tests/media/s3Store.test.ts). It has NOT been run against
 * a real bucket: no account or bucket exists yet. Before launch, run docs/backend/MEDIA_STORAGE.md section "First run against a real bucket".
 *
 * Settings (names only; values are never logged or put in an error message):
 *   MEDIA_S3_BUCKET      the bucket name (setting it selects this store when MEDIA_UPLOADS_ENABLED=1)
 *   MEDIA_S3_ACCESS_KEY  HMAC access key (for GCS: a service account's HMAC key)
 *   MEDIA_S3_SECRET      its secret
 *   MEDIA_S3_ENDPOINT    default https://storage.googleapis.com (must be https, except localhost for tests)
 *   MEDIA_S3_REGION      default "auto" (what GCS expects; use the real region name for AWS)
 *   MEDIA_S3_TIMEOUT_MS  per request, default 10000
 *
 * Presigned uploads sign the method, key, expiry and Content-Type header, so the client must send the declared type. The URL does not fix the
 * file size and is not single-use: completion checks size, sha256 and type against the declared values (service.ts) and the quarantine prefix
 * should carry a short lifecycle rule in the bucket (docs/backend/MEDIA_STORAGE.md).
 */
import crypto from "node:crypto";
import { checkKey, type ObjectHead, type ObjectStore, type Presigned, type PresignGet, type PresignPut } from "./objectStore";

const sha256hex = (v: string | Buffer): string => crypto.createHash("sha256").update(v).digest("hex");
const hmac = (k: string | Buffer, s: string): Buffer => crypto.createHmac("sha256", k).update(s).digest();

/** RFC 3986 encoding as SigV4 wants it: everything but unreserved characters, and "/" kept in paths. */
export const uriEncode = (s: string, keepSlash = false): string =>
  [...Buffer.from(s, "utf8")].map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9_.~-]/.test(c) || (keepSlash && c === "/") ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }).join("");

export interface V4Input {
  method: string;
  /** Already URI-encoded path ("/bucket/key"). */
  path: string;
  /** Unencoded name/value pairs. */
  query: [string, string][];
  /** Headers to sign (names are lower-cased here). */
  headers: Record<string, string>;
  payloadHash: string;
  accessKey: string;
  secret: string;
  region: string;
  service: string;
  /** 20150830T123600Z */
  amzDate: string;
}
export interface V4Output { signature: string; signedHeaders: string; scope: string }

export const canonicalQuery = (q: [string, string][]): string =>
  q.map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");

export function signV4(i: V4Input): V4Output {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.headers)) lower[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  const names = Object.keys(lower).sort();
  const day = i.amzDate.slice(0, 8), scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const canonical = [i.method, i.path, canonicalQuery(i.query), names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), i.payloadHash].join("\n");
  const sts = ["AWS4-HMAC-SHA256", i.amzDate, scope, sha256hex(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac("AWS4" + i.secret, day), i.region), i.service), "aws4_request");
  return { signature: crypto.createHmac("sha256", kSigning).update(sts).digest("hex"), signedHeaders: names.join(";"), scope };
}

const amzNow = (d: Date): string => d.toISOString().replace(/[-:]|\.\d{3}/g, "");

export interface S3Config { bucket: string; accessKey: string; secret: string; endpoint: string; region: string; timeoutMs: number }

/** The settings, or the reasons they are unusable. Names only. */
export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { config: S3Config | null; problems: string[] } {
  if (!env.MEDIA_S3_BUCKET) return { config: null, problems: [] };
  const problems: string[] = [];
  if (!env.MEDIA_S3_ACCESS_KEY) problems.push("MEDIA_S3_BUCKET is set but MEDIA_S3_ACCESS_KEY is missing");
  if (!env.MEDIA_S3_SECRET) problems.push("MEDIA_S3_BUCKET is set but MEDIA_S3_SECRET is missing");
  const endpoint = (env.MEDIA_S3_ENDPOINT || "https://storage.googleapis.com").replace(/\/+$/, "");
  let u: URL | null = null;
  try { u = new URL(endpoint); } catch { problems.push("MEDIA_S3_ENDPOINT is not a valid URL"); }
  if (u && u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) problems.push("MEDIA_S3_ENDPOINT must be https");
  if (!/^[a-z0-9][a-z0-9._-]{1,220}$/.test(env.MEDIA_S3_BUCKET)) problems.push("MEDIA_S3_BUCKET is not a valid bucket name");
  if (problems.length) return { config: null, problems };
  return { config: { bucket: env.MEDIA_S3_BUCKET, accessKey: env.MEDIA_S3_ACCESS_KEY!, secret: env.MEDIA_S3_SECRET!, endpoint, region: env.MEDIA_S3_REGION || "auto", timeoutMs: Number(env.MEDIA_S3_TIMEOUT_MS) || 10_000 }, problems: [] };
}

/** An error that names the operation and the HTTP status, never the key, the URL, a credential or the response body. */
export class ObjectStoreError extends Error {
  constructor(op: string, readonly status: number | null) { super(`object store ${op} failed${status ? ` (HTTP ${status})` : " (no answer)"}`); }
}

const decodeXml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (xml: string, name: string): string | undefined => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? decodeXml(m[1]) : undefined; };

export class S3CompatibleStore implements ObjectStore {
  readonly kind = "s3" as const;
  private host: string;
  private basePath: string;
  constructor(private c: S3Config, private clock: () => Date = () => new Date(), private fetcher: typeof fetch = fetch) {
    const u = new URL(c.endpoint);
    this.host = u.host;
    this.basePath = u.pathname.replace(/\/+$/, "");
  }

  private path(key?: string): string { return `${this.basePath}/${uriEncode(this.c.bucket)}${key === undefined ? "" : "/" + uriEncode(checkKey(key), true)}`; }
  private url(path: string, query: [string, string][]): string { const q = canonicalQuery(query); return `${new URL(this.c.endpoint).origin}${path}${q ? "?" + q : ""}`; }

  /** One signed request with a single retry on a network error or a 5xx answer (every operation here is safe to repeat). */
  private async send(op: string, method: string, key: string | undefined, query: [string, string][], body?: Buffer, contentType?: string): Promise<Response> {
    let last: ObjectStoreError = new ObjectStoreError(op, null);
    for (let attempt = 0; attempt < 2; attempt++) {
      const payloadHash = sha256hex(body ?? "");
      const headers: Record<string, string> = { host: this.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzNow(this.clock()) };
      if (contentType) headers["content-type"] = contentType;
      const path = this.path(key);
      const sig = signV4({ method, path, query, headers, payloadHash, accessKey: this.c.accessKey, secret: this.c.secret, region: this.c.region, service: "s3", amzDate: headers["x-amz-date"] });
      const send: Record<string, string> = { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${this.c.accessKey}/${sig.scope}, SignedHeaders=${sig.signedHeaders}, Signature=${sig.signature}` };
      delete send.host; // set by fetch from the URL
      try {
        const r = await this.fetcher(this.url(path, query), { method, headers: send, body: body ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(this.c.timeoutMs) });
        if (r.status < 500) return r;
        last = new ObjectStoreError(op, r.status);
        await r.arrayBuffer().catch(() => undefined);
      } catch { last = new ObjectStoreError(op, null); }
    }
    throw last;
  }
  private async ok(op: string, r: Response, allow: number[] = []): Promise<Response> {
    if ((r.status >= 200 && r.status < 300) || allow.includes(r.status)) return r;
    await r.arrayBuffer().catch(() => undefined);
    throw new ObjectStoreError(op, r.status);
  }

  async put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void> {
    await this.ok("put", await this.send("put", "PUT", key, [], data, opts?.contentType ?? "application/octet-stream"));
  }
  async get(key: string): Promise<Buffer | null> {
    const r = await this.ok("get", await this.send("get", "GET", key, []), [404]);
    return r.status === 404 ? (await r.arrayBuffer(), null) : Buffer.from(await r.arrayBuffer());
  }
  async head(key: string): Promise<ObjectHead | null> {
    const r = await this.ok("head", await this.send("head", "HEAD", key, []), [404]);
    if (r.status === 404) return null;
    const modified = r.headers.get("last-modified");
    return { key, size: Number(r.headers.get("content-length") ?? 0), modifiedAt: (modified ? new Date(modified) : this.clock()).toISOString() };
  }
  async delete(key: string): Promise<void> { await this.ok("delete", await this.send("delete", "DELETE", key, []), [404]); }
  async list(prefix: string): Promise<ObjectHead[]> {
    const out: ObjectHead[] = [];
    let token: string | undefined;
    do {
      const q: [string, string][] = [["list-type", "2"], ["prefix", `${prefix}/`]];
      if (token) q.push(["continuation-token", token]);
      const xml = await (await this.ok("list", await this.send("list", "GET", undefined, q))).text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = tag(m[1], "Key"), size = tag(m[1], "Size"), at = tag(m[1], "LastModified");
        if (key) out.push({ key, size: Number(size ?? 0), modifiedAt: (at ? new Date(at) : this.clock()).toISOString() });
      }
      token = tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : undefined;
    } while (token);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** A query-string (presigned) URL: the host, and any header the client must send, are part of what is signed. */
  private presign(method: "PUT" | "GET", key: string, expiresInSeconds: number, now: Date | undefined, headers: Record<string, string>, extra: [string, string][]): Presigned {
    const at = now ?? this.clock();
    const seconds = Math.min(Math.max(1, Math.floor(expiresInSeconds)), 7 * 24 * 3600);
    const amzDate = amzNow(at), day = amzDate.slice(0, 8);
    const signed = { host: this.host, ...headers };
    const names = Object.keys(signed).map((n) => n.toLowerCase()).sort().join(";");
    const query: [string, string][] = [
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${this.c.accessKey}/${day}/${this.c.region}/s3/aws4_request`], ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(seconds)], ["X-Amz-SignedHeaders", names], ...extra,
    ];
    const path = this.path(key);
    const sig = signV4({ method, path, query, headers: signed, payloadHash: "UNSIGNED-PAYLOAD", accessKey: this.c.accessKey, secret: this.c.secret, region: this.c.region, service: "s3", amzDate });
    return { url: this.url(path, [...query, ["X-Amz-Signature", sig.signature]]), headers, expiresAt: new Date(at.getTime() + seconds * 1000).toISOString() };
  }
  async presignPut(key: string, o: PresignPut): Promise<Presigned> {
    return this.presign("PUT", key, o.expiresInSeconds, o.now, { "content-type": o.contentType }, []);
  }
  async presignGet(key: string, o: PresignGet): Promise<Presigned> {
    return this.presign("GET", key, o.expiresInSeconds, o.now, {}, [["response-content-type", o.contentType]]);
  }
}

/** Builds the store the environment selects, or null when MEDIA_S3_BUCKET is not set. Throws with the problems (names only) when it is set badly. */
export function s3StoreFromEnv(env: NodeJS.ProcessEnv = process.env): S3CompatibleStore | null {
  const { config, problems } = s3ConfigFromEnv(env);
  if (problems.length) throw new Error("S3-compatible media store: " + problems.join("; "));
  return config ? new S3CompatibleStore(config) : null;
}
