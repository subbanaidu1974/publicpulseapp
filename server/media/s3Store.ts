/**
 * S3-compatible object store adapter (S-258). Works with AWS S3, Google Cloud Storage (interoperability mode), Cloudflare R2, MinIO, Backblaze B2.
 * AWS Signature Version 4 is hand-written on node:crypto (about 60 lines) and requests go through fetch, so there is no new dependency.
 *
 * Presigned upload URLs sign the host and the content type; the declared size is not part of the signature (browsers set Content-Length
 * themselves and some providers refuse it as a signed header), so the size and sha256 are checked at completion, as for every adapter.
 * Large `put` calls use multipart upload internally (create, parts, complete; abort on failure). Presigned multipart for browsers is not offered.
 * The tests never call a real provider: they use an in-process fake server.
 */
import crypto from "node:crypto";
import { checkKey, type ObjectHead, type ObjectStore, type Presigned, type PresignGet, type PresignPut } from "./objectStore";

export interface S3Config {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Origin of the service, for example https://storage.googleapis.com. Default https://s3.<region>.amazonaws.com. */
  endpoint?: string;
  /** Put the bucket in the path (https://host/bucket/key) instead of the host name. Needed by MinIO and many other endpoints. */
  pathStyle?: boolean;
  /** put() of more bytes than this goes by multipart. Default 16 MiB. */
  multipartThresholdBytes?: number;
  /** Size of one part. Default 8 MiB; S3 refuses parts under 5 MiB except the last. */
  partBytes?: number;
  requestTimeoutMs?: number;
}

const sha256hex = (d: crypto.BinaryLike): string => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (k: crypto.BinaryLike, d: string): Buffer => crypto.createHmac("sha256", k).update(d).digest();
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const amzDate = (d: Date): string => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const EMPTY = sha256hex("");
const xmlText = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));

export class S3Error extends Error {
  constructor(readonly status: number, readonly code: string, op: string) { super(`S3 ${op} failed: ${status} ${code}`); }
}

export class S3ObjectStore implements ObjectStore {
  readonly kind = "s3" as const;
  private readonly origin: URL;
  private readonly threshold: number;
  private readonly part: number;

  constructor(private c: S3Config) {
    if (!c.bucket || !c.region || !c.accessKeyId || !c.secretAccessKey) throw new Error("S3 store needs bucket, region, access key id and secret access key");
    this.origin = new URL(c.endpoint || `https://s3.${c.region}.amazonaws.com`);
    this.threshold = c.multipartThresholdBytes ?? 16 * 1024 * 1024;
    this.part = c.partBytes ?? 8 * 1024 * 1024;
  }

  /** Host and path of an object (or of the bucket when key is empty). */
  private target(key: string): { host: string; path: string } {
    const k = key ? "/" + key.split("/").map(enc).join("/") : "";
    const base = this.origin.pathname.replace(/\/$/, "");
    if (this.c.pathStyle) return { host: this.origin.host, path: `${base}/${enc(this.c.bucket)}${k}` };
    return { host: `${this.c.bucket}.${this.origin.host}`, path: `${base}${k}` || "/" };
  }

  private canonicalQuery(q: Record<string, string>): string {
    return Object.entries(q).map(([k, v]) => [enc(k), enc(v)] as const).sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");
  }
  private sign(method: string, path: string, query: string, headers: Record<string, string>, payloadHash: string, at: Date): { signature: string; signedHeaders: string; scope: string } {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
    const names = Object.keys(lower).sort();
    const signedHeaders = names.join(";");
    const canonical = [method, path, query, names.map((n) => `${n}:${lower[n]}\n`).join(""), signedHeaders, payloadHash].join("\n");
    const day = amzDate(at).slice(0, 8);
    const scope = `${day}/${this.c.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate(at), scope, sha256hex(canonical)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac("AWS4" + this.c.secretAccessKey, day), this.c.region), "s3"), "aws4_request");
    return { signature: crypto.createHmac("sha256", signingKey).update(toSign).digest("hex"), signedHeaders, scope };
  }

  private async call(method: string, key: string, o: { query?: Record<string, string>; body?: Buffer | string; contentType?: string; op: string; okStatuses?: number[] }): Promise<{ status: number; body: Buffer; headers: Headers }> {
    const t = this.target(key);
    const at = new Date();
    const body = o.body === undefined ? undefined : Buffer.from(o.body);
    const payloadHash = body ? sha256hex(body) : EMPTY;
    const headers: Record<string, string> = { "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate(at) };
    if (this.c.sessionToken) headers["x-amz-security-token"] = this.c.sessionToken;
    if (o.contentType) headers["content-type"] = o.contentType;
    const query = this.canonicalQuery(o.query ?? {});
    const s = this.sign(method, t.path, query, { host: t.host, ...headers }, payloadHash, at);
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.c.accessKeyId}/${s.scope}, SignedHeaders=${s.signedHeaders}, Signature=${s.signature}`;
    const res = await fetch(`${this.origin.protocol}//${t.host}${t.path}${query ? "?" + query : ""}`, { method, headers, body, signal: AbortSignal.timeout(this.c.requestTimeoutMs ?? 30_000) });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!(res.ok || (o.okStatuses ?? []).includes(res.status))) throw new S3Error(res.status, xmlText(buf.toString("utf8"), "Code")[0] ?? "", o.op);
    return { status: res.status, body: buf, headers: res.headers };
  }

  async put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void> {
    checkKey(key);
    const contentType = opts?.contentType || "application/octet-stream";
    if (data.length <= this.threshold) { await this.call("PUT", key, { body: data, contentType, op: "put" }); return; }
    const created = await this.call("POST", key, { query: { uploads: "" }, contentType, op: "multipart create" });
    const uploadId = xmlText(created.body.toString("utf8"), "UploadId")[0];
    if (!uploadId) throw new Error("S3 multipart create returned no upload id");
    try {
      const etags: string[] = [];
      for (let off = 0, n = 1; off < data.length; off += this.part, n++) {
        const r = await this.call("PUT", key, { query: { partNumber: String(n), uploadId }, body: data.subarray(off, off + this.part), op: "multipart part" });
        const etag = r.headers.get("etag");
        if (!etag) throw new Error("S3 multipart part returned no ETag");
        etags.push(etag);
      }
      const esc = (e: string): string => e.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${esc(e)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const done = await this.call("POST", key, { query: { uploadId }, body: xml, contentType: "application/xml", op: "multipart complete" });
      // S3 can answer 200 with an error document.
      if (/<Error>/.test(done.body.toString("utf8"))) throw new S3Error(200, xmlText(done.body.toString("utf8"), "Code")[0] ?? "", "multipart complete");
    } catch (e) {
      await this.call("DELETE", key, { query: { uploadId }, op: "multipart abort" }).catch(() => undefined);
      throw e;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const r = await this.call("GET", checkKey(key), { op: "get", okStatuses: [404] });
    if (r.status === 404) {
      if (xmlText(r.body.toString("utf8"), "Code")[0] === "NoSuchBucket") throw new S3Error(404, "NoSuchBucket", "get");
      return null;
    }
    return r.body;
  }
  async head(key: string): Promise<ObjectHead | null> {
    const r = await this.call("HEAD", checkKey(key), { op: "head", okStatuses: [404] });
    if (r.status === 404) return null;
    return { key, size: Number(r.headers.get("content-length") ?? 0), modifiedAt: new Date(r.headers.get("last-modified") ?? 0).toISOString() };
  }
  async delete(key: string): Promise<void> { await this.call("DELETE", checkKey(key), { op: "delete", okStatuses: [404] }); }

  async list(prefix: string): Promise<ObjectHead[]> {
    checkKey(prefix + "/x");
    const out: ObjectHead[] = [];
    let token = "";
    for (;;) {
      const r = await this.call("GET", "", { query: { "list-type": "2", prefix: prefix + "/", ...(token ? { "continuation-token": token } : {}) }, op: "list" });
      const xml = r.body.toString("utf8");
      for (const block of xml.split("<Contents>").slice(1)) {
        const [k] = xmlText(block, "Key"), [size] = xmlText(block, "Size"), [mod] = xmlText(block, "LastModified");
        if (k) out.push({ key: k, size: Number(size), modifiedAt: new Date(mod).toISOString() });
      }
      token = xmlText(xml, "IsTruncated")[0] === "true" ? xmlText(xml, "NextContinuationToken")[0] ?? "" : "";
      if (!token) break;
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  private presign(method: "PUT" | "GET", key: string, expiresInSeconds: number, now: Date, extra: Record<string, string>, headers: Record<string, string>): Presigned {
    if (!(expiresInSeconds > 0 && expiresInSeconds <= 604_800)) throw new Error("presign lifetime must be between 1 second and 7 days");
    const t = this.target(checkKey(key));
    const all: Record<string, string> = { host: t.host, ...headers };
    const q: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.c.accessKeyId}/${amzDate(now).slice(0, 8)}/${this.c.region}/s3/aws4_request`,
      "X-Amz-Date": amzDate(now),
      "X-Amz-Expires": String(Math.floor(expiresInSeconds)),
      "X-Amz-SignedHeaders": Object.keys(all).map((h) => h.toLowerCase()).sort().join(";"),
      ...extra,
    };
    if (this.c.sessionToken) q["X-Amz-Security-Token"] = this.c.sessionToken;
    const query = this.canonicalQuery(q);
    const s = this.sign(method, t.path, query, all, "UNSIGNED-PAYLOAD", now);
    return { url: `${this.origin.protocol}//${t.host}${t.path}?${query}&X-Amz-Signature=${s.signature}`, headers, expiresAt: new Date(now.getTime() + expiresInSeconds * 1000).toISOString() };
  }
  async presignPut(key: string, o: PresignPut): Promise<Presigned> {
    return this.presign("PUT", key, o.expiresInSeconds, o.now ?? new Date(), {}, { "content-type": o.contentType });
  }
  async presignGet(key: string, o: PresignGet): Promise<Presigned> {
    return this.presign("GET", key, o.expiresInSeconds, o.now ?? new Date(), { "response-content-type": o.contentType }, {});
  }
}

/** The S3 settings from MEDIA_S3_* variables, or null when MEDIA_S3_BUCKET is unset. The constructor throws when the bucket is set but the rest is not. */
export function s3ConfigFromEnv(env: NodeJS.ProcessEnv): S3Config | null {
  if (!env.MEDIA_S3_BUCKET) return null;
  const num = (v: string | undefined): number | undefined => (v ? Number(v) : undefined);
  return {
    bucket: env.MEDIA_S3_BUCKET, region: env.MEDIA_S3_REGION || "", accessKeyId: env.MEDIA_S3_ACCESS_KEY_ID || "", secretAccessKey: env.MEDIA_S3_SECRET_ACCESS_KEY || "",
    sessionToken: env.MEDIA_S3_SESSION_TOKEN || undefined, endpoint: env.MEDIA_S3_ENDPOINT || undefined, pathStyle: env.MEDIA_S3_PATH_STYLE === "1",
    multipartThresholdBytes: num(env.MEDIA_S3_MULTIPART_THRESHOLD_BYTES), partBytes: num(env.MEDIA_S3_PART_BYTES),
  };
}
