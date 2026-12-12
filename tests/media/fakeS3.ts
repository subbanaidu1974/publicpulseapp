import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { signV4 } from "../../server/media/s3Store";

/** A fake S3 endpoint on 127.0.0.1 that verifies the SigV4 signature (header or query string) of every request with a shared secret. For tests only. */
export const AK = "TESTACCESSKEY", SK = "test-secret-not-real", BUCKET = "pp-test-bucket";
const sha = (b: Buffer | string): string => crypto.createHash("sha256").update(b).digest("hex");
export interface Obj { data: Buffer; type: string; at: Date }
export class FakeS3 {
  objects = new Map<string, Obj>();
  requests: { method: string; path: string }[] = [];
  failNext = 0; // answer 503 this many times
  authFailures = 0;
  private srv = http.createServer((req, res) => void this.handle(req, res));
  port = 0;
  async start(): Promise<void> { await new Promise<void>((r) => this.srv.listen(0, "127.0.0.1", r)); this.port = (this.srv.address() as AddressInfo).port; }
  async stop(): Promise<void> { await new Promise<void>((r) => this.srv.close(() => r())); }

  private verify(req: http.IncomingMessage, url: URL, body: Buffer): boolean {
    const q = [...url.searchParams.entries()];
    const get = (n: string) => url.searchParams.get(n);
    let signature: string, signedHeaders: string, amzDate: string, payloadHash: string, scope: string;
    if (get("X-Amz-Signature")) {
      signature = get("X-Amz-Signature")!; signedHeaders = get("X-Amz-SignedHeaders")!; amzDate = get("X-Amz-Date")!; payloadHash = "UNSIGNED-PAYLOAD";
      scope = get("X-Amz-Credential")!.split("/").slice(1).join("/");
      const age = Date.now() - Date.parse(amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
      if (age > Number(get("X-Amz-Expires")) * 1000) return false;
      q.splice(q.findIndex(([k]) => k === "X-Amz-Signature"), 1);
    } else {
      const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(String(req.headers.authorization ?? ""));
      if (!m || m[1] !== AK) return false;
      scope = m[2]; signedHeaders = m[3]; signature = m[4]; amzDate = String(req.headers["x-amz-date"]); payloadHash = String(req.headers["x-amz-content-sha256"]);
      if (payloadHash !== sha(body)) return false; // the body really is what was signed
    }
    const headers: Record<string, string> = {};
    for (const n of signedHeaders.split(";")) headers[n] = n === "host" ? String(req.headers.host) : String(req.headers[n] ?? "");
    const want = signV4({ method: req.method!, path: url.pathname.replace(/%7E/gi, "~"), query: q, headers, payloadHash, accessKey: AK, secret: SK, region: scope.split("/")[1], service: "s3", amzDate });
    return want.signature === signature && want.scope === scope;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks), url = new URL(req.url!, `http://${req.headers.host}`);
    this.requests.push({ method: req.method!, path: url.pathname });
    if (this.failNext > 0) { this.failNext--; res.statusCode = 503; return void res.end("<Error>busy</Error>"); }
    if (!this.verify(req, url, body)) { this.authFailures++; res.statusCode = 403; return void res.end("<Error>SignatureDoesNotMatch</Error>"); }
    const m = /^\/([^/]+)(?:\/(.+))?$/.exec(decodeURIComponent(url.pathname));
    if (!m || m[1] !== BUCKET) { res.statusCode = 404; return void res.end(); }
    const key = m[2];
    if (!key && req.method === "GET") return this.list(url, res);
    if (!key) { res.statusCode = 400; return void res.end(); }
    if (req.method === "PUT") { this.objects.set(key, { data: body, type: String(req.headers["content-type"] ?? ""), at: new Date() }); res.statusCode = 200; return void res.end(); }
    const o = this.objects.get(key);
    if (req.method === "DELETE") { this.objects.delete(key); res.statusCode = 204; return void res.end(); }
    if (!o) { res.statusCode = 404; return void res.end("<Error>NoSuchKey</Error>"); }
    res.setHeader("content-length", String(o.data.length)); res.setHeader("last-modified", o.at.toUTCString()); res.setHeader("content-type", url.searchParams.get("response-content-type") ?? o.type);
    res.statusCode = 200; res.end(req.method === "HEAD" ? undefined : o.data);
  }
  private list(url: URL, res: http.ServerResponse): void {
    const prefix = url.searchParams.get("prefix") ?? "", after = url.searchParams.get("continuation-token") ?? "";
    const all = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
    const page = all.slice(0, 2), more = all.length > 2;
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page[page.length - 1]}</NextContinuationToken>` : ""}` +
      page.map((k) => { const o = this.objects.get(k)!; return `<Contents><Key>${k}</Key><Size>${o.data.length}</Size><LastModified>${o.at.toISOString()}</LastModified></Contents>`; }).join("") + "</ListBucketResult>";
    res.statusCode = 200; res.setHeader("content-type", "application/xml"); res.end(xml);
  }
}

