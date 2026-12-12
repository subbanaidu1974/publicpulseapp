/**
 * A simulator of an S3-compatible bucket, for tests and development only (S-258). It implements `ObjectStore` with `kind: "s3"` and keeps
 * objects in memory. It does not name or imitate any vendor: it behaves like the part of the S3 API the design allows (put, get, head, delete,
 * list, presigned put and get), so the media service can be exercised against a store where the CLIENT sends the file straight to the bucket and
 * the server only learns of it at completion.
 *
 * The presigned URL carries an HMAC over method, key, expiry, size and content type. `acceptPut` plays the bucket: it checks the signature, the
 * expiry, the declared size and the content type, then stores the bytes. As in a real bucket, the URL is NOT single-use (a second PUT overwrites);
 * the service's checksum at completion is what protects the content. Never use this in production (`MEDIA_UPLOADS_ENABLED=1` still needs a real store).
 */
import crypto from "node:crypto";
import { checkKey, type ObjectHead, type ObjectStore, type Presigned, type PresignGet, type PresignPut } from "../../media/objectStore";

export type SimFail = { status: 403 | 400 | 404; code: "bad_signature" | "expired" | "size_mismatch" | "type_mismatch" | "no_such_key" };
export type SimResult = { status: 200 } | SimFail;

export class SimulatedS3Store implements ObjectStore {
  readonly kind = "s3" as const;
  private objects = new Map<string, { data: Buffer; modifiedAt: Date; type: string }>();
  /** Every call made, for tests that check what the service asked of the store (no object bytes). */
  readonly calls: { op: string; key: string }[] = [];
  /** Make `put` fail (a store outage); the message carries no data. */
  failPuts = false;

  constructor(private secret = "sim-secret", private host = "https://sim-bucket.invalid", private clock: () => Date = () => new Date()) {}

  private sig(method: string, key: string, exp: number, size: number, type: string): string {
    return crypto.createHmac("sha256", this.secret).update([method, key, exp, size, type].join("\n")).digest("base64url");
  }
  private url(method: string, key: string, exp: number, size: number, type: string): string {
    const q = new URLSearchParams({ "X-Expires": String(exp), "X-Size": String(size), "X-Type": type, "X-Signature": this.sig(method, key, exp, size, type) });
    return `${this.host}/${checkKey(key)}?${q}`;
  }

  async put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void> {
    this.calls.push({ op: "put", key });
    if (this.failPuts) throw new Error("simulated store outage");
    this.objects.set(checkKey(key), { data: Buffer.from(data), modifiedAt: this.clock(), type: opts?.contentType ?? "application/octet-stream" });
  }
  async get(key: string): Promise<Buffer | null> { this.calls.push({ op: "get", key }); const o = this.objects.get(checkKey(key)); return o ? Buffer.from(o.data) : null; }
  async head(key: string): Promise<ObjectHead | null> {
    const o = this.objects.get(checkKey(key));
    return o ? { key, size: o.data.length, modifiedAt: o.modifiedAt.toISOString() } : null;
  }
  async delete(key: string): Promise<void> { this.calls.push({ op: "delete", key }); this.objects.delete(checkKey(key)); }
  async list(prefix: string): Promise<ObjectHead[]> {
    return [...this.objects.entries()].filter(([k]) => k.startsWith(prefix + "/")).map(([k, o]) => ({ key: k, size: o.data.length, modifiedAt: o.modifiedAt.toISOString() })).sort((a, b) => a.key.localeCompare(b.key));
  }
  async presignPut(key: string, o: PresignPut): Promise<Presigned> {
    const exp = (o.now ?? this.clock()).getTime() + o.expiresInSeconds * 1000;
    return { url: this.url("PUT", key, exp, o.size, o.contentType), headers: { "content-type": o.contentType }, expiresAt: new Date(exp).toISOString() };
  }
  async presignGet(key: string, o: PresignGet): Promise<Presigned> {
    const exp = (o.now ?? this.clock()).getTime() + o.expiresInSeconds * 1000;
    return { url: this.url("GET", key, exp, 0, o.contentType), headers: {}, expiresAt: new Date(exp).toISOString() };
  }

  private parse(url: string, method: "PUT" | "GET", now: Date): { key: string; size: number; type: string } | SimFail {
    let u: URL;
    try { u = new URL(url); } catch { return { status: 400, code: "bad_signature" }; }
    const key = decodeURIComponent(u.pathname.slice(1));
    const exp = Number(u.searchParams.get("X-Expires")), size = Number(u.searchParams.get("X-Size")), type = u.searchParams.get("X-Type") ?? "";
    let want: Buffer;
    try { checkKey(key); want = Buffer.from(this.sig(method, key, exp, size, type)); } catch { return { status: 403, code: "bad_signature" }; }
    const got = Buffer.from(u.searchParams.get("X-Signature") ?? "");
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { status: 403, code: "bad_signature" };
    if (now.getTime() >= exp) return { status: 403, code: "expired" };
    return { key, size, type };
  }

  /** The bucket receiving a client's PUT to a presigned URL. */
  async acceptPut(url: string, headers: Record<string, string>, body: Buffer, now: Date = this.clock()): Promise<SimResult> {
    const p = this.parse(url, "PUT", now);
    if ("status" in p) return p;
    const type = (headers["content-type"] ?? headers["Content-Type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== p.type) return { status: 403, code: "type_mismatch" };
    if (body.length !== p.size) return { status: 400, code: "size_mismatch" };
    await this.put(p.key, body, { contentType: type });
    return { status: 200 };
  }
  /** The bucket answering a presigned GET. */
  async acceptGet(url: string, now: Date = this.clock()): Promise<{ status: 200; data: Buffer } | SimFail> {
    const p = this.parse(url, "GET", now);
    if ("status" in p) return p;
    const data = await this.get(p.key);
    return data ? { status: 200, data } : { status: 404, code: "no_such_key" };
  }

  /** Test helper: pretend an object was written at another time (for the orphan sweeper). */
  touch(key: string, at: Date): void { const o = this.objects.get(key); if (o) o.modifiedAt = at; }
  keys(): string[] { return [...this.objects.keys()].sort(); }
}
