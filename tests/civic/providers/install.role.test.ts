import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getKeys, isDevKeyProvider, migrate, resetDbForTests, setKeyProvider } from "../../../server/civic/core";
import { productionProblems } from "../../../server/civic/guards";
import { awsRoleConfigProblems, installProvidersFromEnv, resetProviderStateForTests, startKeyWarmup } from "../../../server/civic/providers/install";
import { startAwsKmsSim, type AwsKmsSim } from "../../../server/civic/providers/mock/awsKmsServer";
import { setProviderLogger } from "../../../server/civic/providers/util";

const KEYS = ["NODE_ENV", "CIVIC_AWS_KMS_KEY_ID", "CIVIC_AWS_KMS_REGION", "CIVIC_AWS_KMS_ENDPOINT", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_REGION", "CIVIC_KMS_URL", "CIVIC_AWS_ROLE_ARN", "CIVIC_AWS_ROLE_SESSION_NAME", "CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE", "CIVIC_AWS_STS_ENDPOINT"];
const saved: Record<string, string | undefined> = {};
const ROLE = "arn:aws:iam::123456789012:role/civic-kms";
const TOKEN = "web-identity-TOKEN-VALUE-do-not-leak";

/** Fake STS over loopback http (allowed outside production). Answers with the KMS simulator's own credentials, as if they were the role's. */
function startFakeSts(kms: AwsKmsSim) {
  const bodies: string[] = []; let mode: "ok" | "denied" = "ok";
  const srv = http.createServer((req, res) => {
    const ch: Buffer[] = []; req.on("data", (c: Buffer) => ch.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(ch).toString("utf8"));
      if (mode === "denied") return void res.writeHead(403).end(JSON.stringify({ Error: { Code: "AccessDenied", Message: `leak ${TOKEN}` } }));
      const creds = { AccessKeyId: kms.accessKeyId, SecretAccessKey: kms.secretAccessKey, SessionToken: "role-session-token", Expiration: Date.now() / 1000 + 3600 };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: creds } } }));
    });
  });
  return new Promise<{ url: string; bodies: string[]; deny: () => void; close: () => Promise<void> }>((resolve) => srv.listen(0, "127.0.0.1", () =>
    resolve({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, bodies, deny: () => { mode = "denied"; }, close: () => new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) })));
}

describe("AWS role credentials env switch (S-174, fake STS and KMS simulator only)", () => {
  let kms: AwsKmsSim; let sts: Awaited<ReturnType<typeof startFakeSts>>; let tokenFile: string; let logs: string[];
  beforeEach(async () => {
    resetDbForTests(); migrate(); logs = []; setProviderLogger((l) => logs.push(typeof l === "string" ? l : JSON.stringify(l)));
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    kms = await startAwsKmsSim(); sts = await startFakeSts(kms);
    tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wi-")), "token"); fs.writeFileSync(tokenFile, TOKEN + "\n");
  });
  afterEach(async () => {
    await kms.close(); await sts.close();
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    setKeyProvider(null); resetProviderStateForTests(); setProviderLogger(null); resetDbForTests();
  });
  const base = () => ({ CIVIC_AWS_KMS_KEY_ID: "alias/civic", CIVIC_AWS_KMS_REGION: kms.region, CIVIC_AWS_KMS_ENDPOINT: kms.url }) as Record<string, string>;
  const roleEnv = () => ({ ...base(), CIVIC_AWS_ROLE_ARN: ROLE, CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile, CIVIC_AWS_STS_ENDPOINT: sts.url, CIVIC_AWS_ROLE_SESSION_NAME: "civic-test" }) as NodeJS.ProcessEnv;

  it("role variables install the provider; warm-up gets credentials from STS (web identity) and KMS accepts them, with no static keys", async () => {
    expect(installProvidersFromEnv(roleEnv()).keys).toBe(true);
    expect(isDevKeyProvider()).toBe(false);
    await startKeyWarmup();
    expect(kms.calls.Encrypt).toBeGreaterThan(0);
    expect(kms.badSignatures).toBe(0);
    expect(getKeys().hmac("phone", "+919876500000")).toMatch(/^[0-9a-f]{64}$/);
    expect(sts.bodies.length).toBe(1); // cached across the whole warm-up
    expect(sts.bodies[0]).toContain("Action=AssumeRoleWithWebIdentity");
    expect(sts.bodies[0]).toContain("RoleSessionName=civic-test");
    expect(sts.bodies[0]).toContain(`WebIdentityToken=${TOKEN}`);
  });

  it("default stays off: static keys work exactly as before and STS is never called", async () => {
    const env = { ...base(), AWS_ACCESS_KEY_ID: kms.accessKeyId, AWS_SECRET_ACCESS_KEY: kms.secretAccessKey } as NodeJS.ProcessEnv;
    expect(awsRoleConfigProblems(env)).toEqual([]);
    installProvidersFromEnv(env); await startKeyWarmup();
    expect(kms.calls.Encrypt).toBeGreaterThan(0); expect(sts.bodies).toHaveLength(0);
  });

  it("fails closed: role together with static keys, role without token file, token file without role, insecure STS endpoint, missing token file", () => {
    const stat = { AWS_ACCESS_KEY_ID: "AKIAX", AWS_SECRET_ACCESS_KEY: "secret-xyz" };
    expect(() => installProvidersFromEnv({ ...roleEnv(), ...stat })).toThrow(/together with static AWS_ACCESS_KEY_ID/);
    expect(() => installProvidersFromEnv({ ...roleEnv(), AWS_SESSION_TOKEN: "t" })).toThrow(/static/);
    expect(() => installProvidersFromEnv({ ...base(), CIVIC_AWS_ROLE_ARN: ROLE, ...stat } as NodeJS.ProcessEnv)).toThrow(/CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE is missing/);
    expect(() => installProvidersFromEnv({ ...base(), CIVIC_AWS_ROLE_ARN: ROLE } as NodeJS.ProcessEnv)).toThrow(/half-configured/);
    expect(() => installProvidersFromEnv({ ...base(), CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile, ...stat } as NodeJS.ProcessEnv)).toThrow(/CIVIC_AWS_ROLE_ARN is missing/);
    expect(() => installProvidersFromEnv({ ...roleEnv(), CIVIC_AWS_STS_ENDPOINT: "ftp://x" } as NodeJS.ProcessEnv)).toThrow(/https/);
    expect(() => installProvidersFromEnv({ ...roleEnv(), CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile + ".nope" })).toThrow(/does not exist/);
    expect(isDevKeyProvider()).toBe(true); // nothing was installed by any refusal
  });

  it("an empty token file or an STS refusal keeps the keys unwarmed and never logs the token or secrets", async () => {
    fs.writeFileSync(tokenFile, "  \n");
    installProvidersFromEnv(roleEnv());
    await startKeyWarmup();
    expect(kms.calls.Encrypt).toBe(0);
    setKeyProvider(null); resetProviderStateForTests();
    fs.writeFileSync(tokenFile, TOKEN); sts.deny();
    installProvidersFromEnv(roleEnv());
    await startKeyWarmup();
    expect(kms.calls.Encrypt).toBe(0);
    const all = logs.join("\n");
    expect(all).toContain("warm_failed");
    for (const secret of [TOKEN, kms.secretAccessKey, "role-session-token"]) expect(all).not.toContain(secret);
  });

  it("production guard accepts a role config without static keys and reports the bad combinations without values", () => {
    process.env.NODE_ENV = "production";
    Object.assign(process.env, roleEnv(), { CIVIC_AWS_KMS_ENDPOINT: "https://kms.example.org", CIVIC_AWS_STS_ENDPOINT: "https://sts.example.org" });
    const ok = productionProblems().join("\n");
    expect(ok).not.toContain("AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are missing");
    expect(ok).not.toContain("CIVIC_AWS_ROLE_ARN");
    process.env.AWS_SECRET_ACCESS_KEY = "super-secret-value";
    const bad = productionProblems().join("\n");
    expect(bad).toContain("together with static AWS_ACCESS_KEY_ID");
    expect(bad).not.toContain("super-secret-value");
    delete process.env.AWS_SECRET_ACCESS_KEY; process.env.CIVIC_AWS_STS_ENDPOINT = "http://sts.example.org";
    expect(productionProblems().join("\n")).toContain("CIVIC_AWS_STS_ENDPOINT must be https");
    process.env.CIVIC_AWS_STS_ENDPOINT = "https://sts.example.org"; delete process.env.CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE;
    expect(productionProblems().join("\n")).toContain("CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE is missing");
  });
});
