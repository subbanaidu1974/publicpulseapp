import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AK, BUCKET, FakeS3, SK } from "./fakeS3";
import { ObjectStoreError, S3CompatibleStore, canonicalQuery, s3ConfigFromEnv, s3StoreFromEnv, signV4, uriEncode, type S3Config } from "../../server/media/s3Store";

/** The S3-compatible object store (S-258): the SigV4 signer against the published test vector, and the adapter against a local fake endpoint that checks every signature. */
const REGION = "auto";
const sha = (b: Buffer | string): string => crypto.createHash("sha256").update(b).digest("hex");

describe("SigV4 signer @E2E-436", () => {
  it("reproduces the published AWS 'get-vanilla' test vector", () => {
    const r = signV4({ method: "GET", path: "/", query: [], headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" }, payloadHash: sha(""),
      accessKey: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service", amzDate: "20150830T123600Z" });
    expect(r.signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(r.signedHeaders).toBe("host;x-amz-date");
  });
  it("encodes paths and queries the way S3 signs them", () => {
    expect(uriEncode("a b/ü~.-_", true)).toBe("a%20b/%C3%BC~.-_");
    expect(uriEncode("a/b")).toBe("a%2Fb");
    expect(canonicalQuery([["prefix", "quarantine/"], ["list-type", "2"], ["a", "b c"]])).toBe("a=b%20c&list-type=2&prefix=quarantine%2F");
  });
});

describe("S3-compatible store against a fake endpoint @E2E-436", () => {
  let fake: FakeS3, store: S3CompatibleStore, cfg: S3Config;
  beforeEach(async () => {
    fake = new FakeS3(); await fake.start();
    cfg = { bucket: BUCKET, accessKey: AK, secret: SK, endpoint: `http://127.0.0.1:${fake.port}`, region: REGION, timeoutMs: 2000 };
    store = new S3CompatibleStore(cfg);
  });
  afterEach(async () => { await fake.stop(); });

  it("puts, gets, heads, lists and deletes with signatures the endpoint accepts", async () => {
    const data = crypto.randomBytes(5000);
    await store.put("quarantine/abc123", data, { contentType: "image/jpeg" });
    expect(fake.objects.get(`quarantine/abc123`)!.type).toBe("image/jpeg");
    expect(await store.get("quarantine/abc123")).toEqual(data);
    const h = await store.head("quarantine/abc123");
    expect(h).toMatchObject({ key: "quarantine/abc123", size: 5000 });
    expect(Date.now() - Date.parse(h!.modifiedAt)).toBeLessThan(60_000);
    expect(await store.get("quarantine/none")).toBeNull();
    expect(await store.head("quarantine/none")).toBeNull();
    await store.delete("quarantine/abc123");
    await store.delete("quarantine/abc123"); // deleting a missing object is not an error
    expect(await store.get("quarantine/abc123")).toBeNull();
    expect(fake.authFailures).toBe(0);
  });
  it("lists across pages and only under the prefix", async () => {
    for (const k of ["quarantine/a", "quarantine/b", "quarantine/c", "quarantine/d", "quarantine/e", "private/x"]) await store.put(k, Buffer.from(k));
    const l = await store.list("quarantine");
    expect(l.map((o) => o.key)).toEqual(["quarantine/a", "quarantine/b", "quarantine/c", "quarantine/d", "quarantine/e"]);
    expect(l[0].size).toBe("quarantine/a".length);
    expect(fake.requests.filter((r) => r.method === "GET" && r.path === `/${BUCKET}`).length).toBe(3);
    expect(fake.authFailures).toBe(0);
  });
  it("keys with characters that must be percent-encoded are signed correctly", async () => {
    const k = "private/IMG_0001.final-v2.jpg";
    await store.put(k, Buffer.from("x"));
    expect(await store.get(k)).toEqual(Buffer.from("x"));
    expect(fake.authFailures).toBe(0);
  });
  it("a presigned PUT works for the declared content type only, and a presigned GET returns the file", async () => {
    const t0 = new Date();
    const up = await store.presignPut("quarantine/up1", { size: 11, contentType: "image/jpeg", expiresInSeconds: 600, now: t0 });
    expect(up.headers).toEqual({ "content-type": "image/jpeg" });
    expect(new Date(up.expiresAt).getTime()).toBe(t0.getTime() + 600_000);
    expect(up.url).not.toContain(SK);
    const ok = await fetch(up.url, { method: "PUT", headers: up.headers, body: new Uint8Array(Buffer.from("hello world")) });
    expect(ok.status).toBe(200);
    expect(fake.objects.get("quarantine/up1")!.data.toString()).toBe("hello world");
    const wrongType = await fetch(up.url, { method: "PUT", headers: { "content-type": "text/html" }, body: new Uint8Array(Buffer.from("x")) });
    expect(wrongType.status).toBe(403);
    const asGet = await fetch(up.url, { method: "GET" }); // a PUT link cannot be used to download
    expect(asGet.status).toBe(403);
    const down = await store.presignGet("quarantine/up1", { expiresInSeconds: 300, contentType: "image/jpeg" });
    const got = await fetch(down.url);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).toString()).toBe("hello world");
    expect(got.headers.get("content-type")).toBe("image/jpeg");
    const tampered = await fetch(down.url.replace("quarantine%2Fup1", "x").replace("/quarantine/up1", "/quarantine/up2"));
    expect(tampered.status).toBe(403);
  });
  it("an expired presigned URL is refused", async () => {
    const old = new Date(Date.now() - 3600_000);
    const up = await store.presignPut("quarantine/up2", { size: 1, contentType: "image/png", expiresInSeconds: 60, now: old });
    const r = await fetch(up.url, { method: "PUT", headers: up.headers, body: new Uint8Array(Buffer.from("x")) });
    expect(r.status).toBe(403);
    expect(fake.objects.has("quarantine/up2")).toBe(false);
  });
  it("retries once on a server error and then reports the status without the key or the secret", async () => {
    fake.failNext = 1;
    await store.put("quarantine/r1", Buffer.from("x"));
    expect(fake.objects.has("quarantine/r1")).toBe(true);
    fake.failNext = 2;
    const err = await store.put("quarantine/r2", Buffer.from("x")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect((err as Error).message).toBe("object store put failed (HTTP 503)");
    expect((err as Error).message).not.toMatch(/r2|TESTACCESS|secret/);
  });
  it("a wrong secret is a refusal (403), not a silent success, and an unreachable endpoint is an error", async () => {
    const bad = new S3CompatibleStore({ ...cfg, secret: "wrong" });
    await expect(bad.put("quarantine/z", Buffer.from("x"))).rejects.toThrow("object store put failed (HTTP 403)");
    const down = new S3CompatibleStore({ ...cfg, endpoint: "http://127.0.0.1:1", timeoutMs: 300 });
    await expect(down.get("quarantine/z")).rejects.toThrow("object store get failed (no answer)");
  });
  it("rejects unsafe keys before any request", async () => {
    await expect(store.get("../etc/passwd")).rejects.toThrow("unsafe object key");
    await expect(store.put("quarantine/a b", Buffer.from("x"))).rejects.toThrow("unsafe object key");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("S3 settings from the environment @E2E-436", () => {
  it("is off without MEDIA_S3_BUCKET and builds the store when complete", () => {
    expect(s3StoreFromEnv({})).toBeNull();
    const s = s3StoreFromEnv({ MEDIA_S3_BUCKET: "pp-photos", MEDIA_S3_ACCESS_KEY: "a", MEDIA_S3_SECRET: "b" } as NodeJS.ProcessEnv);
    expect(s?.kind).toBe("s3");
    expect(s3ConfigFromEnv({ MEDIA_S3_BUCKET: "pp-photos", MEDIA_S3_ACCESS_KEY: "a", MEDIA_S3_SECRET: "b" } as NodeJS.ProcessEnv).config).toMatchObject({ endpoint: "https://storage.googleapis.com", region: "auto", timeoutMs: 10000 });
  });
  it("names the missing variables and never repeats a value", () => {
    const { problems } = s3ConfigFromEnv({ MEDIA_S3_BUCKET: "pp-photos", MEDIA_S3_SECRET: "hunter2-secret", MEDIA_S3_ENDPOINT: "http://storage.example.com" } as NodeJS.ProcessEnv);
    expect(problems).toEqual(["MEDIA_S3_BUCKET is set but MEDIA_S3_ACCESS_KEY is missing", "MEDIA_S3_ENDPOINT must be https"]);
    expect(problems.join()).not.toContain("hunter2");
    expect(() => s3StoreFromEnv({ MEDIA_S3_BUCKET: "pp-photos" } as NodeJS.ProcessEnv)).toThrow(/MEDIA_S3_ACCESS_KEY is missing; MEDIA_S3_BUCKET is set but MEDIA_S3_SECRET is missing/);
    expect(s3ConfigFromEnv({ MEDIA_S3_BUCKET: "Bad Bucket!", MEDIA_S3_ACCESS_KEY: "a", MEDIA_S3_SECRET: "b" } as NodeJS.ProcessEnv).problems).toEqual(["MEDIA_S3_BUCKET is not a valid bucket name"]);
  });
});
