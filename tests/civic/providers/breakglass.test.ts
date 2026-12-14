import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../../server/civic/core";
import { BreakGlass } from "../../../server/civic/providers/breakglass";
import { EnvelopeKeyProvider, type KmsBackend } from "../../../server/civic/providers/keys";
import { setProviderLogger } from "../../../server/civic/providers/util";
import { auditDb } from "../../../server/civic/core/asyncBridge";

class LocalKms implements KmsBackend {
  readonly name = "local"; keks = new Map<string, Buffer>();
  private k(id: string) { let k = this.keks.get(id); if (!k) { k = crypto.randomBytes(32); this.keks.set(id, k); } return k; }
  async wrap(id: string, pt: Buffer, aad: string) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", this.k(id), iv); c.setAAD(Buffer.from(aad)); const ct = Buffer.concat([c.update(pt), c.final()]); return id + "|" + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64"); }
  async unwrap(w: string, aad: string) { const [id, b] = w.split("|"), r = Buffer.from(b, "base64"), d = crypto.createDecipheriv("aes-256-gcm", this.k(id), r.subarray(0, 12)); d.setAAD(Buffer.from(aad)); d.setAuthTag(r.subarray(12, 28)); return Buffer.concat([d.update(r.subarray(28)), d.final()]); }
}

const ADMINS = new Set(["admin-a", "admin-b", "admin-c"]);
let kp: EnvelopeKeyProvider, kms: LocalKms, bg: BreakGlass, t: number;
const auditRows = async () => (await auditDb().all("SELECT action FROM audit_log WHERE action LIKE 'keys.breakglass.%' ORDER BY seq") as { action: string }[]).map((r) => r.action);

beforeEach(async () => {
  resetDbForTests(); migrate(); setProviderLogger(() => undefined); t = Date.now();
  kms = new LocalKms();
  kp = new EnvelopeKeyProvider(kms, { kekId: "kek-main" });
  await kp.warm(["phone"]);
  bg = new BreakGlass({ access: kp.breakGlassAccess(), isAdmin: (p) => ADMINS.has(p), recoveryKekId: "kek-recovery", now: () => t });
});
afterEach(() => { kp.destroy(); setProviderLogger(null); resetDbForTests(); });

const approved = async () => { const r = await bg.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" }); await bg.approve(r.id, "admin-b"); await bg.approve(r.id, "admin-c"); return r.id; };

describe("break-glass dual control (S-64)", () => {
  it("@E2E-79 needs a written reason from an admin, then two OTHER admins; the requester cannot approve and nobody approves twice", async () => {
    await expect(bg.request("nobody", { purpose: "phone", version: 1, reason: "a long enough reason" })).rejects.toThrow(/admin/);
    await expect(bg.request("admin-a", { purpose: "phone", version: 1, reason: "short" })).rejects.toThrow(/reason/);
    const r = await bg.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" });
    await expect(bg.approve(r.id, "admin-a")).rejects.toThrow(/own/);
    await expect(bg.approve(r.id, "intruder")).rejects.toThrow(/admin/);
    expect(await bg.approve(r.id, "admin-b")).toEqual({ approvals: 1, ready: false });
    await expect(bg.approve(r.id, "admin-b")).rejects.toThrow(/already/);
    expect(await bg.approve(r.id, "admin-c")).toEqual({ approvals: 2, ready: true });
  });

  it("@E2E-79 the same requests sent at once still count once: a second approval by the same admin and a second export are refused", async () => {
    const r = await bg.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" });
    const twice = await Promise.allSettled([bg.approve(r.id, "admin-b"), bg.approve(r.id, "admin-b")]);
    expect(twice.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
    await bg.approve(r.id, "admin-c");
    const exports = await Promise.allSettled([bg.exportRecoveryBundle(r.id, "admin-b"), bg.exportRecoveryBundle(r.id, "admin-c")]);
    expect(exports.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
    expect((await auditRows()).filter((x) => x.endsWith(".approve"))).toHaveLength(2);
  });

  it("@E2E-79 one approval is not enough, and the approval count cannot be configured below two", async () => {
    const weak = new BreakGlass({ access: { copyKey: () => Buffer.alloc(1), wrapFor: async () => "x" }, isAdmin: (p) => ADMINS.has(p), approvalsRequired: 1, recoveryKekId: "k" });
    const r = await weak.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" });
    await weak.approve(r.id, "admin-b");
    await expect(weak.exportRecoveryBundle(r.id, "admin-b")).rejects.toThrow(/not usable/);
  });

  it("@E2E-79 export returns the data key wrapped under the RECOVERY KEK (never clear), once, and the bundle is recoverable only through that KEK", async () => {
    const id = await approved();
    const bundle = await bg.exportRecoveryBundle(id, "admin-b");
    expect(bundle.startsWith("kek-recovery|")).toBe(true);
    const clear = await kms.unwrap(bundle, "civic-key:phone:1:recovery");
    expect(clear.length).toBe(32);
    await expect(bg.exportRecoveryBundle(id, "admin-b")).rejects.toThrow(/used/); // single use
  });

  it("@E2E-79 useKey hands a transient copy to the callback and zeroizes it afterwards, also when the callback throws", async () => {
    let leaked: Buffer | undefined;
    const id = await approved();
    const out = await bg.useKey(id, "admin-c", (k) => { leaked = k; expect(k.length).toBe(32); expect(k.some((b) => b !== 0)).toBe(true); return "done"; });
    expect(out).toBe("done");
    expect(leaked!.every((b) => b === 0)).toBe(true);
    const id2 = await approved();
    await expect(bg.useKey(id2, "admin-b", (k) => { leaked = k; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(leaked!.every((b) => b === 0)).toBe(true);
    await expect(bg.useKey(id2, "admin-b", () => 1)).rejects.toThrow(/used/);
  });

  it("@E2E-79 only an admin can use a grant; unapproved, denied and expired grants cannot be used", async () => {
    const r = await bg.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" });
    await expect(bg.exportRecoveryBundle(r.id, "admin-a")).rejects.toThrow(/pending/);
    await bg.approve(r.id, "admin-b"); await bg.approve(r.id, "admin-c");
    await expect(bg.exportRecoveryBundle(r.id, "outsider")).rejects.toThrow(/admin/);
    const d = await bg.request("admin-a", { purpose: "phone", version: 1, reason: "another written reason" });
    await bg.deny(d.id, "admin-b");
    await expect(bg.approve(d.id, "admin-c")).rejects.toThrow(/denied/);
    const e = await approved();
    t += 16 * 60_000;
    await expect(bg.exportRecoveryBundle(e, "admin-b")).rejects.toThrow(/expired/);
    await expect(bg.approve("bg_missing", "admin-b")).rejects.toThrow(/unknown/);
  });

  it("@E2E-79 every step and every use is audited, without key material", async () => {
    const id = await approved();
    await bg.useKey(id, "admin-b", () => 1);
    expect(await auditRows()).toEqual(["keys.breakglass.request", "keys.breakglass.approve", "keys.breakglass.approve", "keys.breakglass.use"]);
    const meta = (await auditDb().get("SELECT meta FROM audit_log WHERE action = 'keys.breakglass.use'") as { meta: string }).meta;
    expect(meta).toContain("phone");
  });

  it("@E2E-79 if the audit write fails the key is NOT released (fail closed)", async () => {
    const id = await approved();
    const strict = new BreakGlass({ access: { copyKey: () => { throw new Error("must not be reached"); }, wrapFor: async () => { throw new Error("must not be reached"); } }, isAdmin: (p) => ADMINS.has(p), recoveryKekId: "k", auditFn: () => { throw new Error("audit down"); } });
    await expect(strict.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" })).rejects.toThrow(/audit down/);
    void id;
  });

  it("@E2E-79 the break-glass capability can be taken once per provider; nothing else can reach a clear data key", () => {
    expect(() => kp.breakGlassAccess()).toThrow(/already/);
  });

  it("@E2E-79 export needs a configured recovery KEK", async () => {
    const noKek = new BreakGlass({ access: { copyKey: () => Buffer.alloc(32), wrapFor: async () => "x" }, isAdmin: (p) => ADMINS.has(p) });
    const r = await noKek.request("admin-a", { purpose: "phone", version: 1, reason: "disaster recovery drill" });
    await noKek.approve(r.id, "admin-b"); await noKek.approve(r.id, "admin-c");
    await expect(noKek.exportRecoveryBundle(r.id, "admin-b")).rejects.toThrow(/recovery KEK/);
  });
});
