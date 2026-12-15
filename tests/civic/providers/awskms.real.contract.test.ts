import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { AwsKmsKeyProvider } from "../../../server/civic/providers/awskms";
import { MemoryKeyRegistry } from "../../../server/civic/providers/keys";
import { REAL_KMS_REQUIRED, realKmsSwitch } from "../../../server/civic/providers/tools/realKmsSwitch";
import type { FetchLike } from "../../../server/civic/providers/util";
import { runKeyProviderContract, type KeyHarness } from "./contract/keys.contract";

/**
 * S-174: the key contract suite against a REAL key service, behind a switch. With the switch absent this file reports the real run as SKIPPED
 * (never passed). Setting it is the owner's step: CIVIC_KMS_CONTRACT_REAL=1 plus the role settings in realKmsSwitch.ts, against a role limited
 * to Encrypt and Decrypt on one key (docs/decisions/S-64-iam-role-policy.TEMPLATE.json). Agents do not set it.
 */
const sw = realKmsSwitch();

describe("the real-key-service switch (S-174)", () => {
  it("@E2E-558 is off unless CIVIC_KMS_CONTRACT_REAL=1 and names every role setting, and never accepts static keys", () => {
    const full = { CIVIC_KMS_CONTRACT_REAL: "1", CIVIC_AWS_KMS_KEY_ID: "alias/x", CIVIC_AWS_KMS_REGION: "r", CIVIC_AWS_ROLE_ARN: "arn:x", CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE: "f" };
    expect(realKmsSwitch({}).enabled).toBe(false);
    expect(realKmsSwitch({ ...full, CIVIC_KMS_CONTRACT_REAL: "0" }).enabled).toBe(false);
    expect(realKmsSwitch(full)).toMatchObject({ enabled: true, missing: [] });
    for (const k of REAL_KMS_REQUIRED) {
      const { [k]: _gone, ...rest } = full as Record<string, string>;
      expect(realKmsSwitch(rest)).toMatchObject({ enabled: false, missing: [k] });
    }
    expect(realKmsSwitch({ ...full, AWS_ACCESS_KEY_ID: "x" }).enabled).toBe(false);
  });
});

if (sw.enabled) {
  const env = process.env;
  const harness = async (o: { cacheTtlMs: number }): Promise<KeyHarness> => {
    let down = false, t = Date.now();
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (down) throw new Error("simulated outage by the test harness");
      try { const pt = (JSON.parse(init.body) as { Plaintext?: string }).Plaintext; if (pt) seen.push(pt); } catch { /* not JSON */ }
      return fetch(url, init) as never;
    };
    const registry = new MemoryKeyRegistry();
    const build = () => new AwsKmsKeyProvider({
      region: env.CIVIC_AWS_KMS_REGION!, endpoint: env.CIVIC_AWS_KMS_ENDPOINT || undefined, kekId: env.CIVIC_AWS_KMS_KEY_ID!, registry, cacheTtlMs: o.cacheTtlMs, now: () => t, timeoutMs: 5000, fetchImpl,
      assumeRole: { roleArn: env.CIVIC_AWS_ROLE_ARN!, sessionName: "pp-contract", endpoint: env.CIVIC_AWS_STS_ENDPOINT || undefined, webIdentityToken: () => fs.readFileSync(env.CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE!, "utf8").trim() },
    });
    const live: AwsKmsKeyProvider[] = [];
    const first = build(); live.push(first);
    return { provider: first, restart: () => { const p = build(); live.push(p); return p; }, breakKms: (on) => { down = on; }, advance: (ms) => { t += ms; }, keyMaterialSeen: () => seen, close: async () => { for (const p of live) p.destroy(); } };
  };
  runKeyProviderContract("AwsKmsKeyProvider + REAL key service (role credentials)", harness);
} else {
  describe.skip(`KeyProvider v2 contract against a REAL key service (SKIPPED: ${sw.reason})`, () => {
    it("@E2E-558 runs the whole key contract suite against the real key service", () => undefined);
  });
}
