/**
 * Object storage behind the media service (S-258, docs/backend/MEDIA_STORAGE.md). `ObjectStore` is shaped on the S3 operations the design allows
 * (put, get, head, delete, list, presigned put and get) so that an S3 adapter can replace the local one without the service changing.
 *
 * `LocalObjectStore` is the only adapter today: files in a folder, and "presigned" URLs that point back at this API and carry an HMAC over the
 * method, key, expiry, size and content type. It is for development and tests; production refuses it when uploads are enabled (router.ts).
 * Single use of an upload URL is enforced by the media row, not by the signature.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

export interface ObjectHead { key: string; size: number; modifiedAt: string }
export interface Presigned { url: string; headers: Record<string, string>; expiresAt: string }
export interface PresignPut { size: number; contentType: string; expiresInSeconds: number; now?: Date }
export interface PresignGet { expiresInSeconds: number; contentType: string; now?: Date }

export interface ObjectStore {
  readonly kind: "local" | "s3";
  put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void>;
  /** The bytes, or null when there is no such object. */
  get(key: string): Promise<Buffer | null>;
  /**
   * The bytes `start` to `end` inclusive, as a stream that reads nothing else (S-303), or null when there is no such object. The caller has the
   * size from `head` and has checked the range against it. A store without it is read whole by range.ts: only simulators and stubs lack it.
   */
  getRange?(key: string, start: number, end: number): Promise<Readable | null>;
  head(key: string): Promise<ObjectHead | null>;
  /** Deleting a missing object is not an error (as in S3). */
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<ObjectHead[]>;
  presignPut(key: string, o: PresignPut): Promise<Presigned>;
  presignGet(key: string, o: PresignGet): Promise<Presigned>;
}

const KEY = /^[a-z]+(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
export function checkKey(key: string): string {
  if (!KEY.test(key) || key.length > 200) throw new Error("unsafe object key");
  return key;
}

export interface SignedRequest { key: string; method: "PUT" | "GET"; exp: number; size: number; type: string }
export type SignedCheck = { ok: true; req: SignedRequest } | { ok: false; reason: "bad_signature" | "expired" };

export class LocalObjectStore implements ObjectStore {
  readonly kind = "local" as const;
  constructor(private dir: string, private secret: string, private urlBase = "/api/v1/civic/media/blob") {}

  private file(key: string): string { return path.join(this.dir, ...checkKey(key).split("/")); }

  async put(key: string, data: Buffer): Promise<void> {
    const file = this.file(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(path.join(this.dir, ".gitignore"), "*\n", { flag: "wx" }).catch(() => undefined);
    // Written beside the target and renamed, so a reader never sees half a file.
    const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, file);
  }
  async get(key: string): Promise<Buffer | null> {
    try { return await fs.readFile(this.file(key)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  }
  async getRange(key: string, start: number, end: number): Promise<Readable | null> {
    let fh;
    try { fh = await fs.open(this.file(key), "r"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    return fh.createReadStream({ start, end, autoClose: true }); // reads from the offset: the rest of the file is never touched
  }
  async head(key: string): Promise<ObjectHead | null> {
    try { const s = await fs.stat(this.file(key)); return { key, size: s.size, modifiedAt: s.mtime.toISOString() }; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  }
  async delete(key: string): Promise<void> { await fs.rm(this.file(key), { force: true }); }
  async list(prefix: string): Promise<ObjectHead[]> {
    const root = path.join(this.dir, ...checkKey(prefix + "/x").split("/").slice(0, -1));
    const out: ObjectHead[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) { await walk(path.join(dir, e.name), `${rel}/${e.name}`); continue; }
        const s = await fs.stat(path.join(dir, e.name)).catch(() => null);
        if (s) out.push({ key: `${rel}/${e.name}`, size: s.size, modifiedAt: s.mtime.toISOString() });
      }
    };
    await walk(root, prefix);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  private sign(r: SignedRequest): string {
    return crypto.createHmac("sha256", this.secret).update([r.method, r.key, r.exp, r.size, r.type].join("\n")).digest("base64url");
  }
  private presign(r: SignedRequest, headers: Record<string, string>): Presigned {
    const q = new URLSearchParams({ key: r.key, exp: String(r.exp), size: String(r.size), type: r.type, sig: this.sign(r) });
    return { url: `${this.urlBase}?${q}`, headers, expiresAt: new Date(r.exp).toISOString() };
  }
  async presignPut(key: string, o: PresignPut): Promise<Presigned> {
    const exp = (o.now ?? new Date()).getTime() + o.expiresInSeconds * 1000;
    return this.presign({ key: checkKey(key), method: "PUT", exp, size: o.size, type: o.contentType }, { "content-type": o.contentType });
  }
  async presignGet(key: string, o: PresignGet): Promise<Presigned> {
    const exp = (o.now ?? new Date()).getTime() + o.expiresInSeconds * 1000;
    return this.presign({ key: checkKey(key), method: "GET", exp, size: 0, type: o.contentType }, {});
  }

  /** Check a request made with one of this adapter's URLs. The method is the one actually used, so a download link cannot upload. */
  verify(method: "PUT" | "GET", query: Record<string, unknown>, now: Date = new Date()): SignedCheck {
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    const r: SignedRequest = { key: s(query.key), method, exp: Number(s(query.exp)), size: Number(s(query.size)), type: s(query.type) };
    if (!KEY.test(r.key) || !Number.isSafeInteger(r.exp) || !Number.isSafeInteger(r.size)) return { ok: false, reason: "bad_signature" };
    const want = Buffer.from(this.sign(r)), got = Buffer.from(s(query.sig));
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, reason: "bad_signature" };
    if (now.getTime() >= r.exp) return { ok: false, reason: "expired" };
    return { ok: true, req: r };
  }
}
