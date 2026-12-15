import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDrillRecord, refuseIfRealKeyService, runBreakGlassDrill, runKeyDrill, runRotationDrill } from "../../../server/civic/providers/tools/keyDrill";

/** S-174 drills against the LOCAL FAKE key service. Their records are SIMULATED; none of this touches a real key service. */
const root = path.resolve(__dirname, "../../..");
const KEYLIKE = /[A-Za-z0-9+/]{40,}={0,2}/;

describe("key drills against the local fake key service (S-174)", () => {
  it("@E2E-559 the rotation drill passes every step and its record is headed SIMULATED, says it is not a real drill, and holds no key-like text", async () => {
    const d = await runRotationDrill();
    expect(d.steps.length).toBeGreaterThanOrEqual(8);
    expect(d.steps.filter((s) => !s.ok)).toEqual([]);
    expect(d.passed).toBe(true);
    const text = formatDrillRecord(d);
    expect(text.split("\n")[0]).toMatch(/^# SIMULATED /);
    expect(text).toMatch(/Not a drill of a real key service/);
    expect(text).toMatch(/Signed off by: nobody/);
    expect(text).not.toMatch(KEYLIKE);
    for (const s of ["dual read", "retire", "restart", "down during a second rotation"]) expect(d.steps.map((x) => x.name).join("\n")).toContain(s);
  });

  it("@E2E-560 the break-glass drill passes every step (dual control, single use, expiry, zeroizing, audit) and its record is headed SIMULATED", async () => {
    const d = await runBreakGlassDrill();
    expect(d.steps.filter((s) => !s.ok)).toEqual([]);
    expect(d.passed).toBe(true);
    expect(d.auditActions).toEqual(expect.arrayContaining(["keys.breakglass.request", "keys.breakglass.approve", "keys.breakglass.export", "keys.breakglass.use"]));
    const text = formatDrillRecord(d);
    expect(text.split("\n")[0]).toMatch(/^# SIMULATED /);
    expect(text).not.toMatch(KEYLIKE);
    for (const s of ["requester cannot approve", "single use", "expires", "zeroizes"]) expect(d.steps.map((x) => x.name).join("\n")).toContain(s);
  });

  it("@E2E-559 the command refuses when a real key service is configured, and refuses an --out name without SIMULATED; it writes the record when allowed", async () => {
    const lines: string[] = [];
    expect(refuseIfRealKeyService({ CIVIC_KMS_URL: "https://x.example" })).toMatch(/real key service/);
    expect(refuseIfRealKeyService({ CIVIC_AWS_KMS_KEY_ID: "k" })).toMatch(/real key service/);
    expect(refuseIfRealKeyService({})).toBeNull();
    expect(await runKeyDrill(["rotation"], { CIVIC_KMS_URL: "https://x.example" }, (s) => lines.push(s))).toBe(2);
    expect(await runKeyDrill(["rotation", "--out", path.join(os.tmpdir(), "record.md")], {}, (s) => lines.push(s))).toBe(2);
    expect(await runKeyDrill(["nonsense"], {}, (s) => lines.push(s))).toBe(2);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dev3-drill-"));
    try {
      const f = path.join(dir, "SIMULATED-rotation.md");
      expect(await runKeyDrill(["rotation", "--out", f], {}, (s) => lines.push(s))).toBe(0);
      expect(fs.readFileSync(f, "utf8").split("\n")[0]).toMatch(/^# SIMULATED/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("@E2E-559 the committed drill records exist, carry SIMULATED in the first heading and the file name, and say all steps passed", () => {
    for (const f of ["S-64-SIMULATED-rotation-drill-record.md", "S-64-SIMULATED-breakglass-drill-record.md"]) {
      const text = fs.readFileSync(path.join(root, "docs/decisions", f), "utf8");
      expect(text.split(/\r?\n/)[0]).toMatch(/^# SIMULATED /);
      expect(text).toMatch(/Result: all steps passed/);
      expect(text).not.toMatch(KEYLIKE);
    }
  });
});

describe("policy templates for the owner (S-174)", () => {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(root, "docs/decisions", f), "utf8")) as { Version: string; Id: string; Statement: Record<string, unknown>[] };

  it("@E2E-561 the role policy parses, allows only Encrypt and Decrypt, names exactly one key (no wildcard), and is marked a template with placeholders unfilled", () => {
    const p = read("S-64-iam-role-policy.TEMPLATE.json");
    expect(p.Id).toMatch(/^TEMPLATE-not-applied/);
    expect(p.Statement).toHaveLength(1);
    const s = p.Statement[0];
    expect(s.Effect).toBe("Allow");
    expect([...(s.Action as string[])].sort()).toEqual(["kms:Decrypt", "kms:Encrypt"]);
    expect(typeof s.Resource).toBe("string"); // one resource, not a list
    expect(s.Resource).toMatch(/^arn:aws:kms:<REGION>:<ACCOUNT_ID>:key\/<KEY_ID>$/);
    expect(JSON.stringify(p)).not.toMatch(/\*|\b\d{12}\b/);
    expect(s).not.toHaveProperty("NotAction");
    expect(s).not.toHaveProperty("NotResource");
  });

  it("@E2E-561 the trust policy parses, allows only AssumeRoleWithWebIdentity for one federated provider with audience and subject conditions, and is unfilled", () => {
    const p = read("S-64-iam-trust-policy.TEMPLATE.json");
    expect(p.Id).toMatch(/^TEMPLATE-not-applied/);
    expect(p.Statement).toHaveLength(1);
    const s = p.Statement[0] as { Action: string; Principal: { Federated: string }; Condition: { StringEquals: Record<string, string> } };
    expect(s.Action).toBe("sts:AssumeRoleWithWebIdentity");
    expect(Object.keys(s.Principal)).toEqual(["Federated"]);
    expect(typeof s.Principal.Federated).toBe("string");
    expect(Object.keys(s.Condition.StringEquals).map((k) => k.split(":").pop()).sort()).toEqual(["aud", "sub"]);
    expect(JSON.stringify(p)).not.toMatch(/\*|\b\d{12}\b/);
    expect(JSON.stringify(p)).toMatch(/<ACCOUNT_ID>/);
  });
});
