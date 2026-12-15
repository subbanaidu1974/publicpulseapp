/**
 * An `ObjectStore` for an S3-compatible bucket (S-258), with no dependency: requests are signed with AWS Signature Version 4 using node:crypto and
 * sent with fetch. No provider is assumed beyond the S3 API (put, get, head, delete, list, list versions, multipart, presigned put and get).
 *
 * `delete` removes EVERY version and delete marker of a key (S-262). Every caller of delete means "these bytes must go" (purge, erasure, takedown,
 * the plain file in quarantine), and on a versioned bucket a plain DELETE only hides them. The soft delete and recovery window live in the database.
 * A provider that answers "not implemented" to the version listing has no versions, and gets a plain delete. Any other failure throws, so the
 * caller keeps the row and tries again.
 */
import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { checkKey, type ObjectHead, type ObjectStore, type Presigned, type PresignGet, type PresignPut } from "./objectStore";

export interface S3Config {
  endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string;
  /** `endpoint/bucket/key` (default) instead of `bucket.endpoint/key`. */
  pathStyle: boolean;
  /** Value of x-amz-server-side-encryption on every new object, or null to send none. */
  sse: "AES256" | "aws:kms" | null;
  sseKmsKeyId: string | null;
  /** Objects larger than this are written with a multipart upload. */
  partSize: number;
  timeoutMs: number;
}

export const MIN_PART = 5 * 1024 * 1024;
/** S3 allows at most 10 000 parts in one upload. */
export const MAX_PARTS = 10_000;
export interface PartDone { number: number; etag: string }
const DEFAULT_PART = 16 * 1024 * 1024;

/** The configuration from the environment, or every reason it cannot be used. */
export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { config: S3Config; problems: string[] } | { config: null; problems: string[] } {
  const v = (n: string): string => (env[n] ?? "").trim();
  const problems: string[] = [];
  for (const n of ["MEDIA_S3_ENDPOINT", "MEDIA_S3_BUCKET", "MEDIA_S3_ACCESS_KEY_ID", "MEDIA_S3_SECRET_ACCESS_KEY"]) if (!v(n)) problems.push(n + " is not set");
  let url: URL | null = null;
  if (v("MEDIA_S3_ENDPOINT")) {
    try { url = new URL(v("MEDIA_S3_ENDPOINT")); } catch { problems.push("MEDIA_S3_ENDPOINT is not a URL"); }
    if (url && (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/")) problems.push("MEDIA_S3_ENDPOINT must be http(s)://host[:port] only");
  }
  if (v("MEDIA_S3_BUCKET") && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v("MEDIA_S3_BUCKET"))) problems.push("MEDIA_S3_BUCKET is not a bucket name");
  const sse = v("MEDIA_S3_SSE");
  if (sse && sse !== "AES256" && sse !== "aws:kms") problems.push("MEDIA_S3_SSE must be AES256, aws:kms or empty");
  if (problems.length) return { config: null, problems };
  const part = Number(v("MEDIA_S3_PART_BYTES") || DEFAULT_PART);
  const timeout = Number(v("MEDIA_S3_TIMEOUT_MS") || 60_000);
  return {
    problems: [],
    config: {
      endpoint: url!.origin, region: v("MEDIA_S3_REGION") || "us-east-1", bucket: v("MEDIA_S3_BUCKET"), accessKeyId: v("MEDIA_S3_ACCESS_KEY_ID"), secretAccessKey: v("MEDIA_S3_SECRET_ACCESS_KEY"),
      pathStyle: v("MEDIA_S3_PATH_STYLE") !== "0", sse: (sse || null) as S3Config["sse"], sseKmsKeyId: v("MEDIA_S3_SSE_KMS_KEY_ID") || null,
      partSize: Number.isSafeInteger(part) && part >= MIN_PART ? part : DEFAULT_PART, timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 60_000,
    },
  };
}

/** A failed request: the operation, the status and the store's error code. No key, URL or credential is put in the message. */
export class S3Error extends Error {
  constructor(public op: string, public status: number, public code: string) { super(`object store ${op} failed: ${status} ${code}`); }
}

const sha256hex = (b: Buffer | string): string => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (key: Buffer | string, data: string): Buffer => crypto.createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as SigV4 requires. */
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonicalQuery = (q: Record<string, string>): string => Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
const stamp = (d: Date): string => d.toISOString().replace(/[-:]|\.\d{3}/g, "");
const unxml = (s: string): string => s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#\d+);/g, (_m, e: string) =>
  e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : e === "amp" ? "&" : String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
const tag = (xml: string, name: string): string | null => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]) : null; };
const blocks = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);

export class S3ObjectStore implements ObjectStore {
  readonly kind = "s3" as const;
  constructor(private c: S3Config) {}

  private target(key: string): { host: string; path: string; origin: string } {
    const u = new URL(this.c.endpoint);
    const host = this.c.pathStyle ? u.host : `${this.c.bucket}.${u.host}`;
    const tail = key ? "/" + key.split("/").map(enc).join("/") : "";
    const path = (this.c.pathStyle ? "/" + this.c.bucket : "") + tail || "/";
    return { host, path, origin: `${u.protocol}//${host}` };
  }

  private signature(method: string, path: string, query: string, headers: Record<string, string>, payloadHash: string, amzDate: string): { signature: string; signedHeaders: string; scope: string } {
    const names = Object.keys(headers).sort();
    const signedHeaders = names.join(";");
    const canonical = [method, path, query, names.map((n) => `${n}:${headers[n].trim()}\n`).join(""), signedHeaders, payloadHash].join("\n");
    const day = amzDate.slice(0, 8);
    const scope = `${day}/${this.c.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac("AWS4" + this.c.secretAccessKey, day), this.c.region), "s3"), "aws4_request");
    return { signature: hmac(signingKey, toSign).toString("hex"), signedHeaders, scope };
  }

  /** `streaming`: the timeout covers the wait for the answer only, not the time the caller takes to read the body (a long video range). */
  private async send(op: string, method: string, key: string, opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer | string; streaming?: boolean } = {}): Promise<Response> {
    const t = this.target(key);
    const body = opts.body === undefined ? undefined : Buffer.from(opts.body);
    const hash = sha256hex(body ?? "");
    const amzDate = stamp(new Date());
    const headers: Record<string, string> = { ...opts.headers, "x-amz-content-sha256": hash, "x-amz-date": amzDate };
    const query = canonicalQuery(opts.query ?? {});
    const s = this.signature(method, t.path, query, { ...headers, host: t.host }, hash, amzDate);
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.c.accessKeyId}/${s.scope}, SignedHeaders=${s.signedHeaders}, Signature=${s.signature}`;
    const abort = opts.streaming ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), this.c.timeoutMs) : null;
    try {
      return await fetch(`${t.origin}${t.path}${query ? "?" + query : ""}`, { method, headers, body: body ? new Uint8Array(body) : undefined, redirect: "error", signal: abort ? abort.signal : AbortSignal.timeout(this.c.timeoutMs) });
    } catch { throw new S3Error(op, 0, "unreachable"); } finally { if (timer) clearTimeout(timer); }
  }

  private async fail(op: string, res: Response): Promise<never> {
    const text = await res.text().catch(() => "");
    throw new S3Error(op, res.status, tag(text, "Code") ?? "error");
  }

  /** Bytes in one part of this store's own multipart uploads; a file larger than this goes in parts. */
  get partSize(): number { return this.c.partSize; }
  encryptionHeadersFor(): Record<string, string> { return this.encryptionHeaders(); }
  private encryptionHeaders(): Record<string, string> {
    if (!this.c.sse) return {};
    return { "x-amz-server-side-encryption": this.c.sse, ...(this.c.sse === "aws:kms" && this.c.sseKmsKeyId ? { "x-amz-server-side-encryption-aws-kms-key-id": this.c.sseKmsKeyId } : {}) };
  }

  /** Create the bucket (development and tests; a real bucket is made by the operator, with its policy). Existing is not an error. */
  async createBucket(): Promise<void> {
    const res = await this.send("createBucket", "PUT", "");
    if (res.ok || res.status === 409) return;
    await this.fail("createBucket", res);
  }
  /** Turn bucket versioning on (development and tests, as createBucket). */
  async enableVersioning(): Promise<void> {
    const body = "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>";
    const res = await this.send("versioning", "PUT", "", { query: { versioning: "" }, headers: { "content-md5": crypto.createHash("md5").update(body).digest("base64") }, body });
    if (!res.ok) await this.fail("versioning", res);
  }

  /** "Enabled", "Suspended" or null (never turned on). */
  async versioningStatus(): Promise<string | null> {
    const res = await this.send("versioning", "GET", "", { query: { versioning: "" } });
    if (!res.ok) await this.fail("versioning", res);
    return tag(await res.text(), "Status");
  }
  /** The bucket's lifecycle rules as the store returns them; empty when there are none. */
  async lifecycleRules(): Promise<{ id: string; enabled: boolean; noncurrentDays: number | null }[]> {
    const res = await this.send("lifecycle", "GET", "", { query: { lifecycle: "" } });
    if (!res.ok) {
      const code = tag(await res.text(), "Code");
      if (res.status === 404 && code === "NoSuchLifecycleConfiguration") return [];
      throw new S3Error("lifecycle", res.status, code ?? "error");
    }
    return blocks(await res.text(), "Rule").map((b) => {
      const days = tag(b, "NoncurrentDays");
      return { id: tag(b, "ID") ?? "", enabled: tag(b, "Status") === "Enabled", noncurrentDays: days === null ? null : Number(days) };
    });
  }
  /** Replaces the WHOLE lifecycle configuration with one rule: old versions of every object expire after `noncurrentDays`. */
  async putNoncurrentExpiry(id: string, noncurrentDays: number): Promise<void> {
    if (!Number.isInteger(noncurrentDays) || noncurrentDays < 1 || !/^[A-Za-z0-9-]{1,60}$/.test(id)) throw new Error("a rule needs a plain id and a whole number of days, 1 or more");
    const body = `<LifecycleConfiguration><Rule><ID>${id}</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><NoncurrentVersionExpiration><NoncurrentDays>${noncurrentDays}</NoncurrentDays></NoncurrentVersionExpiration><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule></LifecycleConfiguration>`;
    const res = await this.send("lifecycle", "PUT", "", { query: { lifecycle: "" }, headers: { "content-type": "application/xml", "content-md5": crypto.createHash("md5").update(body).digest("base64") }, body });
    if (!res.ok) await this.fail("lifecycle", res);
    await res.arrayBuffer().catch(() => undefined);
  }

  async put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void> {
    const headers = { "content-type": opts?.contentType ?? "application/octet-stream", ...this.encryptionHeaders() };
    if (data.length > this.c.partSize) return this.putMultipart(checkKey(key), data, headers);
    const res = await this.send("put", "PUT", checkKey(key), { headers, body: data });
    if (!res.ok) await this.fail("put", res);
    await res.arrayBuffer();
  }

  private async putMultipart(key: string, data: Buffer, headers: Record<string, string>): Promise<void> {
    const uploadId = await this.createMultipart(key, headers);
    try {
      const parts: PartDone[] = [];
      for (let n = 1, from = 0; from < data.length; n++, from += this.c.partSize) {
        const res = await this.send("uploadPart", "PUT", key, { query: { partNumber: String(n), uploadId }, body: data.subarray(from, from + this.c.partSize) });
        if (!res.ok) await this.fail("uploadPart", res);
        await res.arrayBuffer();
        const etag = res.headers.get("etag");
        if (!etag) throw new S3Error("uploadPart", res.status, "no_etag");
        parts.push({ number: n, etag });
      }
      await this.completeMultipart(key, uploadId, parts);
    } catch (e) {
      await this.abortMultipart(key, uploadId).catch(() => undefined); // a leftover is for sweepMultipart (multipart.ts) and the bucket's lifecycle rule
      throw e;
    }
  }

  // ---- Multipart uploads for a client that sends the file itself, part by part (S-306) ----

  /** Starts a multipart upload; the returned id names it in every later call. `headers` are the object's content type and encryption headers. */
  async createMultipart(key: string, headers: Record<string, string>): Promise<string> {
    const started = await this.send("multipart", "POST", checkKey(key), { query: { uploads: "" }, headers });
    if (!started.ok) await this.fail("multipart", started);
    const uploadId = tag(await started.text(), "UploadId");
    if (!uploadId) throw new S3Error("multipart", started.status, "no_upload_id");
    return uploadId;
  }
  /** A signed address for one part. The part's exact size is signed (content-length), so the bucket refuses any other size. */
  presignPart(key: string, uploadId: string, partNumber: number, size: number, o: { expiresInSeconds: number; now?: Date }): { url: string; expiresAt: string } {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) throw new RangeError("a part number is 1 to " + MAX_PARTS);
    return this.presign("PUT", key, o, { "content-length": String(size) }, { partNumber: String(partNumber), uploadId });
  }
  /** Joins the parts, in the order given. A 200 that carries an error document is a failure. */
  async completeMultipart(key: string, uploadId: string, parts: PartDone[]): Promise<void> {
    if (!parts.length) throw new S3Error("completeMultipart", 400, "no_parts");
    const xml = parts.map((p) => `<Part><PartNumber>${p.number}</PartNumber><ETag>${p.etag.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}</ETag></Part>`).join("");
    const done = await this.send("completeMultipart", "POST", checkKey(key), { query: { uploadId }, headers: { "content-type": "application/xml" }, body: `<CompleteMultipartUpload>${xml}</CompleteMultipartUpload>` });
    if (!done.ok) await this.fail("completeMultipart", done);
    const text = await done.text(); // a 200 can still carry an error document
    if (text.includes("<Error>")) throw new S3Error("completeMultipart", done.status, tag(text, "Code") ?? "error");
  }
  /** Throws the parts away. An upload that is already gone is not an error. */
  async abortMultipart(key: string, uploadId: string): Promise<void> {
    const res = await this.send("abortMultipart", "DELETE", checkKey(key), { query: { uploadId } });
    if (!res.ok && res.status !== 404) await this.fail("abortMultipart", res);
    await res.arrayBuffer().catch(() => undefined);
  }
  /** The uploads that were started and neither completed nor aborted, under a key prefix such as "quarantine". */
  async listMultipart(prefix: string): Promise<{ key: string; uploadId: string; initiatedAt: string }[]> {
    checkKey(prefix + "/x");
    const out: { key: string; uploadId: string; initiatedAt: string }[] = [];
    let marker: Record<string, string> = {};
    for (;;) {
      const res: Response = await this.send("listMultipart", "GET", "", { query: { uploads: "", ...marker } });
      if (!res.ok) await this.fail("listMultipart", res);
      const xml = await res.text();
      // every open upload is listed and narrowed here: MinIO matches a multipart listing only on an exact key or no prefix at all (seen on the bundled image)
      for (const b of blocks(xml, "Upload")) if (tag(b, "Key")!.startsWith(prefix + "/")) out.push({ key: tag(b, "Key")!, uploadId: tag(b, "UploadId")!, initiatedAt: new Date(tag(b, "Initiated")!).toISOString() });
      if (tag(xml, "IsTruncated") !== "true") return out;
      const next = tag(xml, "NextKeyMarker"), id = tag(xml, "NextUploadIdMarker");
      if (!next) throw new S3Error("listMultipart", res.status, "truncated_without_marker");
      marker = { "key-marker": next, ...(id ? { "upload-id-marker": id } : {}) };
    }
  }
  /** The parts stored so far for an upload, for a client that lost track of which it has sent. */
  async listParts(key: string, uploadId: string): Promise<{ number: number; size: number; etag: string }[]> {
    const res = await this.send("listParts", "GET", checkKey(key), { query: { uploadId } });
    if (!res.ok) await this.fail("listParts", res);
    return blocks(await res.text(), "Part").map((b) => ({ number: Number(tag(b, "PartNumber")), size: Number(tag(b, "Size")), etag: tag(b, "ETag")! }));
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await this.send("get", "GET", checkKey(key));
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const code = tag(await res.text(), "Code");
    if (res.status === 404 && code !== "NoSuchBucket") return null;
    throw new S3Error("get", res.status, code ?? "error");
  }

  /** A `Range` request for these bytes only; the body is streamed to the caller and never gathered. */
  async getRange(key: string, start: number, end: number): Promise<Readable | null> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new RangeError("not a byte range");
    const res = await this.send("getRange", "GET", checkKey(key), { headers: { range: `bytes=${start}-${end}` }, streaming: true });
    if (res.status === 206 && res.body) return Readable.fromWeb(res.body as unknown as NodeReadableStream);
    if (res.status === 200) { await res.body?.cancel().catch(() => undefined); throw new S3Error("getRange", 200, "range_ignored"); } // the store sent the whole object: not passed on as the range
    const code = tag(await res.text(), "Code");
    if (res.status === 404 && code !== "NoSuchBucket") return null;
    throw new S3Error("getRange", res.status, code ?? "error");
  }

  async head(key: string): Promise<ObjectHead | null> {
    const res = await this.send("head", "HEAD", checkKey(key));
    if (res.status === 404) return null;
    if (!res.ok) throw new S3Error("head", res.status, "error");
    return { key, size: Number(res.headers.get("content-length") ?? 0), modifiedAt: new Date(res.headers.get("last-modified") ?? 0).toISOString() };
  }

  async list(prefix: string): Promise<ObjectHead[]> {
    checkKey(prefix + "/x");
    const out: ObjectHead[] = [];
    let token: string | null = null;
    do {
      const res: Response = await this.send("list", "GET", "", { query: { "list-type": "2", prefix: prefix + "/", ...(token ? { "continuation-token": token } : {}) } });
      if (!res.ok) await this.fail("list", res);
      const xml = await res.text();
      for (const b of blocks(xml, "Contents")) out.push({ key: tag(b, "Key")!, size: Number(tag(b, "Size")), modifiedAt: new Date(tag(b, "LastModified")!).toISOString() });
      token = tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : null;
    } while (token);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** Every version and delete marker of exactly this key, or null when the store has no version listing at all. */
  async versions(key: string): Promise<{ versionId: string; deleteMarker: boolean }[] | null> {
    checkKey(key);
    const out: { versionId: string; deleteMarker: boolean }[] = [];
    let marker: Record<string, string> = {};
    for (;;) {
      const res: Response = await this.send("listVersions", "GET", "", { query: { versions: "", prefix: key, ...marker } });
      if (!res.ok) {
        const code = tag(await res.text(), "Code");
        if (res.status === 501 || code === "NotImplemented") return null;
        throw new S3Error("listVersions", res.status, code ?? "error");
      }
      const xml = await res.text();
      for (const [name, deleteMarker] of [["Version", false], ["DeleteMarker", true]] as const) {
        for (const b of blocks(xml, name)) {
          if (tag(b, "Key") !== key) continue; // the prefix also matches longer keys
          const versionId = tag(b, "VersionId");
          if (!versionId) throw new S3Error("listVersions", res.status, "no_version_id");
          out.push({ versionId, deleteMarker });
        }
      }
      if (tag(xml, "IsTruncated") !== "true") return out;
      const next = tag(xml, "NextKeyMarker"), version = tag(xml, "NextVersionIdMarker");
      if (!next) throw new S3Error("listVersions", res.status, "truncated_without_marker");
      marker = { "key-marker": next, ...(version ? { "version-id-marker": version } : {}) };
    }
  }

  async delete(key: string): Promise<void> {
    const versions = await this.versions(key);
    const remove = async (query: Record<string, string>): Promise<void> => {
      const res = await this.send("delete", "DELETE", key, { query });
      if (!res.ok && res.status !== 404) await this.fail("delete", res);
      await res.arrayBuffer().catch(() => undefined);
    };
    if (versions === null) return remove({});
    for (const v of versions) await remove({ versionId: v.versionId });
  }

  private presign(method: "PUT" | "GET", key: string, o: { expiresInSeconds: number; now?: Date }, signed: Record<string, string>, extra: Record<string, string> = {}): { url: string; expiresAt: string } {
    const t = this.target(checkKey(key));
    const now = o.now ?? new Date();
    const amzDate = stamp(now);
    const headers = { ...signed, host: t.host };
    const q: Record<string, string> = {
      ...extra, "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${this.c.accessKeyId}/${amzDate.slice(0, 8)}/${this.c.region}/s3/aws4_request`,
      "X-Amz-Date": amzDate, "X-Amz-Expires": String(o.expiresInSeconds), "X-Amz-SignedHeaders": Object.keys(headers).sort().join(";"),
    };
    const query = canonicalQuery(q);
    const { signature } = this.signature(method, t.path, query, headers, "UNSIGNED-PAYLOAD", amzDate);
    return { url: `${t.origin}${t.path}?${query}&X-Amz-Signature=${signature}`, expiresAt: new Date(now.getTime() + o.expiresInSeconds * 1000).toISOString() };
  }

  /** Bound to the exact size and content type: both are signed headers, so the bucket refuses anything else. The URL is not single use. */
  async presignPut(key: string, o: PresignPut): Promise<Presigned> {
    const headers = { "content-type": o.contentType, ...this.encryptionHeaders() };
    return { ...this.presign("PUT", key, o, { ...headers, "content-length": String(o.size) }), headers }; // a client sets content-length itself
  }
  async presignGet(key: string, o: PresignGet): Promise<Presigned> {
    return { ...this.presign("GET", key, o, {}, { "response-content-type": o.contentType }), headers: {} };
  }
}
