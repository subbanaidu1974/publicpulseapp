import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AwsKmsBackend } from "../../../server/civic/providers/awskms";
import { AssumeRoleCredentials } from "../../../server/civic/providers/stsCredentials";
import { ProviderError, setProviderLogger, type FetchLike } from "../../../server/civic/providers/util";

const SRC = { accessKeyId: "AKIASOURCEKEY0001", secretAccessKey: "source-secret-VALUE-1234567890" };
const ROLE = "arn:aws:iam::123456789012:role/civic-kms";
const T0 = Date.parse("2026-12-01T00:00:00Z");

/** Fake STS: hands out numbered credentials that expire `ttlMs` after issue. */
function fakeSts(clock: { t: number }, ttlMs = 900_000) {
  const st = { calls: [] as { url: string; headers: Record<string, string>; body: string }[], n: 0, mode: "ok" as "ok" | "denied" | "garbage" | "hang" | "expired", delayMs: 0 };
  const fetchImpl: FetchLike = async (url, init) => {
    st.calls.push({ url, headers: init.headers, body: init.body });
    if (st.delayMs) await new Promise((r) => setTimeout(r, st.delayMs));
    if (st.mode === "hang") await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    if (st.mode === "denied") return { status: 403, text: async () => JSON.stringify({ Error: { Code: "AccessDenied", Message: "secret-should-not-leak SessionToken=abc" } }) };
    if (st.mode === "garbage") return { status: 200, text: async () => "<html>nope</html>" };
    const n = ++st.n;
    const exp = st.mode === "expired" ? (clock.t - 1000) / 1000 : (clock.t + ttlMs) / 1000;
    return { status: 200, text: async () => JSON.stringify({ AssumeRoleResponse: { AssumeRoleResult: { Credentials: { AccessKeyId: `ASIAROLE${n}`, SecretAccessKey: `role-secret-${n}-SECRETVALUE`, SessionToken: `role-token-${n}-TOKENVALUE`, Expiration: exp } } } }) };
  };
  return { st, fetchImpl };
}

describe("AssumeRoleCredentials (S-174, fake STS, no network)", () => {
  let logs: string[];
  beforeEach(() => { logs = []; setProviderLogger((l) => logs.push(typeof l === "string" ? l : JSON.stringify(l))); });
  afterEach(() => setProviderLogger(null));
  const clock = { t: T0 };
  const mk = (f: ReturnType<typeof fakeSts>, extra: Partial<ConstructorParameters<typeof AssumeRoleCredentials>[0]> = {}) =>
    new AssumeRoleCredentials({ region: "ap-south-1", roleArn: ROLE, sourceCredentials: SRC, fetchImpl: f.fetchImpl, now: () => clock.t, timeoutMs: 200, ...extra });
  beforeEach(() => { clock.t = T0; });

  it("signs AssumeRole with the source credentials and returns the role credentials", async () => {
    const f = fakeSts(clock); const c = mk(f);
    const got = await c.get();
    expect(got).toEqual({ accessKeyId: "ASIAROLE1", secretAccessKey: "role-secret-1-SECRETVALUE", sessionToken: "role-token-1-TOKENVALUE" });
    const call = f.st.calls[0];
    expect(call.url).toBe("https://sts.ap-south-1.amazonaws.com/");
    expect(call.body).toContain("Action=AssumeRole");
    expect(call.body).toContain(encodeURIComponent(ROLE));
    expect(call.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIASOURCEKEY0001\/\d{8}\/ap-south-1\/sts\/aws4_request/);
    expect(call.headers.authorization).not.toContain(SRC.secretAccessKey);
  });

  it("caches until shortly before expiry, then refreshes", async () => {
    const f = fakeSts(clock); const c = mk(f); // ttl 15 min, skew 5 min
    await c.get(); clock.t += 9 * 60_000; // 6 min left, outside the skew
    expect((await c.get()).accessKeyId).toBe("ASIAROLE1"); expect(c.refreshes).toBe(1);
    clock.t += 2 * 60_000; // 4 min left, inside the skew
    expect((await c.get()).accessKeyId).toBe("ASIAROLE2"); expect(c.refreshes).toBe(2);
  });

  it("refreshes exactly once under concurrent callers", async () => {
    const f = fakeSts(clock); f.st.delayMs = 30; const c = mk(f);
    const all = await Promise.all(Array.from({ length: 25 }, () => c.get()));
    expect(f.st.calls).toHaveLength(1);
    expect(new Set(all.map((x) => x.accessKeyId))).toEqual(new Set(["ASIAROLE1"]));
    clock.t += 11 * 60_000; // stale again
    const more = await Promise.all(Array.from({ length: 25 }, () => c.get()));
    expect(f.st.calls).toHaveLength(2);
    expect(new Set(more.map((x) => x.accessKeyId))).toEqual(new Set(["ASIAROLE2"]));
  });

  it("fails closed when refresh fails: no stale credentials, not cached, retried next call", async () => {
    const f = fakeSts(clock); const c = mk(f);
    await c.get(); clock.t += 12 * 60_000; // inside skew but not yet expired
    f.st.mode = "denied";
    const e = await c.get().catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.message).toBe("STS AssumeRole failed: AccessDenied");
    expect(e.status).toBe(403);
    await expect(c.get()).rejects.toBeInstanceOf(ProviderError); // failure not cached as success
    expect(f.st.calls).toHaveLength(3);
    f.st.mode = "ok";
    expect((await c.get()).accessKeyId).toBe("ASIAROLE2"); // recovers
  });

  it.each(["garbage", "expired"] as const)("rejects an unusable STS answer (%s)", async (mode) => {
    const f = fakeSts(clock); f.st.mode = mode;
    await expect(mk(f).get()).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("times out a hung STS and reports a network-class error", async () => {
    const f = fakeSts(clock); f.st.mode = "hang";
    await expect(mk(f, { timeoutMs: 40 }).get()).rejects.toMatchObject({ kind: "timeout" });
  });

  it("never puts secrets in logs or error messages", async () => {
    const f = fakeSts(clock); const c = mk(f);
    await c.get(); clock.t += 14 * 60_000; f.st.mode = "denied";
    const e = await c.get().catch((x) => x) as Error;
    f.st.mode = "garbage"; const e2 = await c.get().catch((x) => x) as Error;
    const blob = [...logs, e.message, String(e.stack), e2.message].join("\n");
    for (const s of [SRC.secretAccessKey, "role-secret-1", "role-token-1", "secret-should-not-leak", "SessionToken=abc"]) expect(blob).not.toContain(s);
    expect(logs.join("\n")).toContain("refresh_failed");
  });

  it("web-identity variant sends an unsigned request with a fresh token each refresh", async () => {
    const f = fakeSts(clock); let n = 0;
    const c = new AssumeRoleCredentials({ region: "ap-south-1", roleArn: ROLE, webIdentityToken: () => `oidc-token-${++n}`, fetchImpl: f.fetchImpl, now: () => clock.t });
    await c.get(); clock.t += 14 * 60_000; await c.get();
    expect(f.st.calls[0].body).toContain("Action=AssumeRoleWithWebIdentity");
    expect(f.st.calls[0].body).toContain("WebIdentityToken=oidc-token-1");
    expect(f.st.calls[1].body).toContain("WebIdentityToken=oidc-token-2");
    expect(f.st.calls[0].headers.authorization).toBeUndefined();
  });

  it("rejects bad configuration up front", () => {
    const f = fakeSts(clock);
    expect(() => mk(f, { roleArn: "" })).toThrow(/role ARN/);
    expect(() => mk(f, { sourceCredentials: undefined })).toThrow(/sourceCredentials or a webIdentityToken/);
    expect(() => mk(f, { endpoint: "not a url" })).toThrow();
  });
});

describe("AwsKmsBackend with assumeRole (S-174)", () => {
  const clock = { t: T0 };
  beforeEach(() => { clock.t = T0; setProviderLogger(() => undefined); });
  afterEach(() => setProviderLogger(null));

  function world(ttlMs?: number) {
    const sts = fakeSts(clock, ttlMs);
    const kmsAuth: string[] = []; const kmsTokens: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.includes("sts.")) return sts.fetchImpl(url, init);
      kmsAuth.push(init.headers.authorization); kmsTokens.push(init.headers["x-amz-security-token"]);
      return { status: 200, text: async () => JSON.stringify({ CiphertextBlob: "d3JhcHBlZA==" }) };
    };
    return { sts, kmsAuth, kmsTokens, fetchImpl };
  }
  const backend = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) =>
    new AwsKmsBackend({ region: "ap-south-1", credentials: SRC, assumeRole: { roleArn: ROLE }, fetchImpl: w.fetchImpl, now: () => clock.t, timeoutMs: 300, ...extra });

  it("signs KMS calls with the role session token, not the source key, and refreshes near expiry", async () => {
    const w = world(); const b = backend(w);
    await b.wrap("alias/k", Buffer.from("x"), "aad");
    expect(w.kmsAuth[0]).toContain("Credential=ASIAROLE1/");
    expect(w.kmsTokens[0]).toBe("role-token-1-TOKENVALUE");
    clock.t += 11 * 60_000;
    await b.wrap("alias/k", Buffer.from("x"), "aad");
    expect(w.kmsAuth[1]).toContain("Credential=ASIAROLE2/");
    expect(w.sts.st.calls).toHaveLength(2);
  });

  it("fails closed with a clear error and sends nothing to KMS when STS refuses", async () => {
    const w = world(); w.sts.st.mode = "denied"; const b = backend(w);
    await expect(b.wrap("alias/k", Buffer.from("x"), "aad")).rejects.toThrow("STS AssumeRole failed: AccessDenied");
    expect(w.kmsAuth).toHaveLength(0);
  });

  it("default behaviour is unchanged: no assumeRole means static credentials and no STS call", async () => {
    const w = world(); const b = new AwsKmsBackend({ region: "ap-south-1", credentials: SRC, fetchImpl: w.fetchImpl, timeoutMs: 300 });
    await b.wrap("alias/k", Buffer.from("x"), "aad");
    expect(w.sts.st.calls).toHaveLength(0);
    expect(w.kmsAuth[0]).toContain("Credential=AKIASOURCEKEY0001/");
    expect(b.role).toBeUndefined();
    expect(() => new AwsKmsBackend({ region: "ap-south-1", credentials: { accessKeyId: "", secretAccessKey: "" } })).toThrow(/credentials are required/);
  });
});
