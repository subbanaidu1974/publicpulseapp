import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { S3Error, S3ObjectStore, s3ConfigFromEnv } from "../../server/media/s3Store";
import { objectStore, storeKind } from "../../server/media/service";

/** S3 adapter (S-258) against a fake S3 server started here. It recomputes every Signature V4 itself; nothing leaves this machine. */
const AK = "AKIATESTKEY", SK = "test/secret+key", REGION = "ap-south-1", BUCKET = "pp-test";
const sha = (d: crypto.BinaryLike) => crypto.createHash("sha256").update(d).digest("hex");
const hm = (k: crypto.BinaryLike, d: string) => crypto.createHmac("sha256", k).update(d).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

interface Obj { data: Buffer; type: string }
const objects = new Map<string, Obj>();
const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
const log: string[] = [];
let failPart = 0;
let server: http.Server, base = "";

function expected(method: string, path: string, params: [string, string][], hdrs: Record<string, string>, names: string[], payload: string, amz: string, scopeDate: string): string {
  const q = params.filter(([k]) => k !== "X-Amz-Signature").map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const canon = [method, path, q, names.map((n) => `${n}:${hdrs[n]?.trim()}\n`).join(""), names.join(";"), payload].join("\n");
  const key = hm(hm(hm(hm("AWS4" + SK, scopeDate), REGION), "s3"), "aws4_request");
  return crypto.createHmac("sha256", key).update(["AWS4-HMAC-SHA256", amz, `${scopeDate}/${REGION}/s3/aws4_request`, sha(canon)].join("\n")).digest("hex");
}

/** Returns an error reason, or "" when the signature (header or query form) is right. */
function check(req: http.IncomingMessage, url: URL, body: Buffer, now: number): string {
  const params = [...url.searchParams.entries()];
  const hdrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) hdrs[k] = String(v);
  const m = req.method!;
  if (url.searchParams.has("X-Amz-Signature")) {
    const g = (k: string) => url.searchParams.get(k) ?? "";
    const amz = g("X-Amz-Date"), day = amz.slice(0, 8);
    if (g("X-Amz-Credential") !== `${AK}/${day}/${REGION}/s3/aws4_request`) return "credential";
    const t = Date.UTC(+amz.slice(0, 4), +amz.slice(4, 6) - 1, +amz.slice(6, 8), +amz.slice(9, 11), +amz.slice(11, 13), +amz.slice(13, 15));
    if (now > t + Number(g("X-Amz-Expires")) * 1000) return "expired";
    const want = expected(m, url.pathname, params, hdrs, g("X-Amz-SignedHeaders").split(";"), "UNSIGNED-PAYLOAD", amz, day);
    return want === g("X-Amz-Signature") ? "" : "signature";
  }
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(hdrs.authorization ?? "");
  if (!auth || auth[1] !== AK || auth[3] !== REGION) return "auth header";
  if (hdrs["x-amz-content-sha256"] !== sha(body)) return "payload hash";
  const names = auth[4].split(";");
  if (!names.includes("host") || !names.includes("x-amz-date")) return "signed headers";
  return expected(m, url.pathname, params, hdrs, names, hdrs["x-amz-content-sha256"], hdrs["x-amz-date"], auth[2]) === auth[5] ? "" : "signature";
}

const xml = (s: string) => `<?xml version="1.0"?>${s}`;
const err = (res: http.ServerResponse, status: number, code: string) => { res.writeHead(status, { "content-type": "application/xml" }); res.end(xml(`<Error><Code>${code}</Code></Error>`)); };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url!, base);
      const bad = check(req, url, body, Date.now());
      if (bad) return err(res, 403, bad === "expired" ? "ExpiredToken" : "SignatureDoesNotMatch");
      const m = req.method!, q = url.searchParams;
      const rel = url.pathname.split("/").slice(1).map(decodeURIComponent);
      if (rel[0] !== BUCKET) return err(res, 404, "NoSuchBucket");
      const key = rel.slice(1).join("/");
      log.push(`${m} ${key}${url.search.includes("uploadId") || q.has("uploads") ? "?mp" : ""}`);
      if (!key && m === "GET") {
        const all = [...objects.keys()].filter((k) => k.startsWith(q.get("prefix") ?? "")).sort();
        const from = q.get("continuation-token") ? all.indexOf(q.get("continuation-token")!) : 0;
        const page = all.slice(from, from + 2), next = all[from + 2];
        return void res.writeHead(200).end(xml(`<ListBucketResult><IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${page.map((k) => `<Contents><Key>${k}</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><Size>${objects.get(k)!.data.length}</Size></Contents>`).join("")}</ListBucketResult>`));
      }
      if (m === "POST" && q.has("uploads")) { const id = "up" + uploads.size; uploads.set(id, { key, parts: new Map() }); return void res.writeHead(200).end(xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)); }
      if (m === "PUT" && q.has("uploadId")) {
        const u = uploads.get(q.get("uploadId")!); const n = Number(q.get("partNumber"));
        if (!u) return err(res, 404, "NoSuchUpload");
        if (failPart === n) return err(res, 500, "InternalError");
        u.parts.set(n, body); return void res.writeHead(200, { etag: `"${sha(body).slice(0, 16)}"` }).end();
      }
      if (m === "POST" && q.has("uploadId")) {
        const u = uploads.get(q.get("uploadId")!)!; const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((x) => Number(x[1]));
        objects.set(u.key, { data: Buffer.concat(nums.map((n) => u.parts.get(n)!)), type: "application/octet-stream" }); uploads.delete(q.get("uploadId")!);
        return void res.writeHead(200).end(xml("<CompleteMultipartUploadResult/>"));
      }
      if (m === "DELETE" && q.has("uploadId")) { uploads.delete(q.get("uploadId")!); return void res.writeHead(204).end(); }
      if (m === "PUT") { objects.set(key, { data: body, type: String(req.headers["content-type"] ?? "") }); return void res.writeHead(200).end(); }
      const o = objects.get(key);
      if (m === "DELETE") { objects.delete(key); return void res.writeHead(204).end(); }
      if (!o) return m === "HEAD" ? void res.writeHead(404).end() : err(res, 404, "NoSuchKey");
      res.writeHead(200, { "content-length": o.data.length, "last-modified": "Fri, 02 Jan 2026 03:04:05 GMT", "content-type": o.type });
      res.end(m === "HEAD" ? undefined : o.data);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
afterEach(() => { objects.clear(); uploads.clear(); log.length = 0; failPart = 0; });

const store = (o: Partial<ConstructorParameters<typeof S3ObjectStore>[0]> = {}) => new S3ObjectStore({ bucket: BUCKET, region: REGION, accessKeyId: AK, secretAccessKey: SK, endpoint: base, pathStyle: true, ...o });
const K = "quarantine/abc123";

describe("S3ObjectStore", () => {
  it("puts, gets, heads and deletes with a valid Signature V4", async () => {
    const s = store(), data = Buffer.from("hello photo");
    await s.put(K, data, { contentType: "image/png" });
    expect(objects.get(K)!.type).toBe("image/png");
    expect((await s.get(K))!.equals(data)).toBe(true);
    expect(await s.head(K)).toEqual({ key: K, size: data.length, modifiedAt: "2026-01-02T03:04:05.000Z" });
    await s.delete(K);
    expect(await s.get(K)).toBeNull();
    expect(await s.head(K)).toBeNull();
    await s.delete(K); // missing is not an error
  });
  it("is refused by the server with a wrong secret", async () => {
    await expect(store({ secretAccessKey: "wrong" }).put(K, Buffer.from("x"))).rejects.toMatchObject({ status: 403, code: "SignatureDoesNotMatch" });
  });
  it("tells a missing bucket from a missing object", async () => {
    await expect(store({ bucket: "other" }).get(K)).rejects.toBeInstanceOf(S3Error);
  });
  it("lists by prefix across pages", async () => {
    const s = store();
    for (const n of ["a", "b", "c", "d", "e"]) await s.put(`media/${n}`, Buffer.from(n));
    await s.put("quarantine/z", Buffer.from("z"));
    const l = await s.list("media");
    expect(l.map((o) => o.key)).toEqual(["media/a", "media/b", "media/c", "media/d", "media/e"]);
    expect(l[0].size).toBe(1);
  });
  it("uses multipart for large objects and the pieces join in order", async () => {
    const s = store({ multipartThresholdBytes: 10, partBytes: 8 }), data = crypto.randomBytes(30);
    await s.put(K, data);
    expect(objects.get(K)!.data.equals(data)).toBe(true);
    expect(log.filter((l) => l.endsWith("?mp")).length).toBe(1 + 4 + 1);
  });
  it("aborts the multipart upload when a part fails", async () => {
    failPart = 2;
    await expect(store({ multipartThresholdBytes: 10, partBytes: 8 }).put(K, crypto.randomBytes(30))).rejects.toMatchObject({ status: 500 });
    expect(uploads.size).toBe(0);
    expect(objects.has(K)).toBe(false);
  });
  it("works with the bucket in the host name (virtual-hosted style)", async () => {
    // The fake server sees the bucket as a sub-domain of 127.0.0.1 only through DNS, so check the URL a presign produces instead.
    const p = await store({ pathStyle: false, endpoint: "https://storage.example.test" }).presignGet(K, { expiresInSeconds: 60, contentType: "image/png" });
    expect(new URL(p.url).host).toBe(`${BUCKET}.storage.example.test`);
    expect(new URL(p.url).pathname).toBe("/" + K);
  });
  it("presigns upload and download URLs the server accepts, bound to the method and content type", async () => {
    const s = store(), data = Buffer.from("via presigned");
    const up = await s.presignPut(K, { size: data.length, contentType: "image/png", expiresInSeconds: 600 });
    expect(up.headers).toEqual({ "content-type": "image/png" });
    expect(up.url.startsWith(`${base}/${BUCKET}/${K}?`)).toBe(true);
    expect((await fetch(up.url, { method: "PUT", headers: up.headers, body: data })).status).toBe(200);
    expect((await fetch(up.url, { method: "PUT", headers: { "content-type": "text/html" }, body: data })).status).toBe(403);
    expect((await fetch(up.url, { method: "GET" })).status).toBe(403); // an upload link cannot download
    const down = await s.presignGet(K, { expiresInSeconds: 600, contentType: "image/png" });
    const r = await fetch(down.url);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(data)).toBe(true);
    expect((await fetch(down.url.replace(K, "quarantine/other"))).status).toBe(403); // another key breaks the signature
  });
  it("a presigned URL stops working after it expires", async () => {
    const s = store();
    await s.put(K, Buffer.from("x"));
    const old = await s.presignGet(K, { expiresInSeconds: 5, contentType: "image/png", now: new Date(Date.now() - 60_000) });
    expect((await fetch(old.url)).status).toBe(403);
    expect(old.expiresAt).toBe(new Date(Date.now() - 55_000).toISOString().slice(0, 17) + old.expiresAt.slice(17)); // five seconds after its start
  });
  it("refuses unsafe keys and bad lifetimes", async () => {
    const s = store();
    await expect(s.put("../etc/passwd", Buffer.from("x"))).rejects.toThrow("unsafe object key");
    await expect(s.presignGet(K, { expiresInSeconds: 0, contentType: "image/png" })).rejects.toThrow("lifetime");
    await expect(s.presignGet(K, { expiresInSeconds: 8 * 86400, contentType: "image/png" })).rejects.toThrow("lifetime");
  });
});

describe("configuration", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it("is off without MEDIA_S3_BUCKET and the local store stays the default", () => {
    delete process.env.MEDIA_S3_BUCKET;
    expect(s3ConfigFromEnv(process.env)).toBeNull();
    expect(storeKind()).toBe("local");
  });
  it("selects the S3 store from the environment and demands the credentials", () => {
    process.env.MEDIA_S3_BUCKET = BUCKET;
    expect(storeKind()).toBe("s3");
    expect(() => objectStore()).toThrow("access key");
    Object.assign(process.env, { MEDIA_S3_REGION: REGION, MEDIA_S3_ACCESS_KEY_ID: AK, MEDIA_S3_SECRET_ACCESS_KEY: SK, MEDIA_S3_ENDPOINT: base, MEDIA_S3_PATH_STYLE: "1" });
    const s = objectStore();
    expect(s.kind).toBe("s3");
    expect(objectStore()).toBe(s);
  });
});
