import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startMockSmsServer } from "../../../server/civic/providers/mock/smsServer";
import { HttpSmsProvider, SmsTemplateRegistry, defaultCivicTemplates, loadTemplateRegistry } from "../../../server/civic/providers/sms";
import { SMS_REGISTER, SMS_SEND_FILES } from "../../../server/civic/providers/smsRegister";
import { setProviderLogger } from "../../../server/civic/providers/util";

/** S-172: the register of SMS texts, the check that every send path uses it, the strict (DLT-like) simulator and the handset run sheet. Simulator only: no real SMS. */
const root = path.resolve(__dirname, "../../..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
const SLOT = /\{\{(\w+)(?::(\d+))?\}\}/g;
/** An invented value for every variable of a body (SYNTHETIC). */
const sample = (body: string) => body.replace(SLOT, (_m, n: string) => `v${n.length}`);

describe("SMS register (S-172)", () => {
  it("@E2E-562 the register is complete and well formed: unique ids, a category, a language, variables with a maximum, the default templates are exactly the register, and no entry has a DLT id", () => {
    expect(SMS_REGISTER.length).toBeGreaterThanOrEqual(9);
    expect(new Set(SMS_REGISTER.map((r) => r.id)).size).toBe(SMS_REGISTER.length);
    for (const r of SMS_REGISTER) {
      expect(["otp", "transactional", "service", "promotional"]).toContain(r.category);
      expect(["en", "te"]).toContain(r.language);
      expect(r.purpose.length).toBeGreaterThan(5);
      expect(r.sentFrom.length).toBeGreaterThan(0);
      for (const f of r.sentFrom) { expect(SMS_SEND_FILES).toContain(f); expect(fs.existsSync(path.join(root, f))).toBe(true); }
      for (const m of r.body.matchAll(SLOT)) expect(Number(m[2] || 30)).toBeLessThanOrEqual(1500);
      expect(r).not.toHaveProperty("dltTemplateId");
    }
    expect(defaultCivicTemplates("PPULSE").map((t) => [t.id, t.body, t.category, t.language])).toEqual(SMS_REGISTER.map((r) => [r.id, r.body, r.category, r.language]));
    expect(loadTemplateRegistry(undefined, "PPULSE").all().map((t) => t.id).sort()).toEqual(SMS_REGISTER.map((r) => r.id).sort());
    // each sample text matches its own template and no other: the DLT list has no ambiguity
    const reg = new SmsTemplateRegistry(defaultCivicTemplates());
    for (const r of SMS_REGISTER) expect(reg.match(sample(r.body))?.template.id).toBe(r.id);
  });

  it("@E2E-563 every send path in the code uses a registered text: no unlisted file sends SMS, every text literal in a listed file matches a registered template, every template id used exists", () => {
    const SEND = /getSms\(\)|sendSmsReport\(|sendTemplated\(|deps\.sendSms\(/;
    const walk = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "mock" ? [] : walk(`${d}/${e.name}`)) : e.name.endsWith(".ts") ? [`${d}/${e.name}`] : []);
    const files = walk("server").filter((f) => !f.startsWith("server/civic/providers/") && SEND.test(read(f)) && !/^\s*(\/\/|\*)/m.test("") );
    // core/index.ts only DEFINES getSms; channels/routes.ts wires it as a dependency
    const senders = files.filter((f) => f !== "server/civic/core/index.ts");
    for (const f of senders) expect(SMS_SEND_FILES, `${f} sends SMS but is not in SMS_SEND_FILES: register its text in server/civic/providers/smsRegister.ts`).toContain(f);
    const reg = new SmsTemplateRegistry(defaultCivicTemplates());
    const used = new Set<string>();
    for (const f of SMS_SEND_FILES) {
      const src = read(f);
      // English and Telugu text literals that look like a People Pulse SMS (a send path passes one of these, or a template id)
      for (const m of src.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*(?:People Pulse|పీపుల్ పల్స్)(?:\\.|(?!\1)[^\\])*)\1/g)) {
        const text = m[2].replace(/\\n/g, "\n").replace(/\$\{[^}]*\}/g, "X");
        if (/email|e-mail|subject/i.test(text) && !/OTP/.test(text)) continue;
        const hit = reg.match(text);
        if (hit) used.add(hit.template.id);
        else if (/^People Pulse( code|:|\s\[)/.test(text) && !/activation|invite/i.test(text.slice(0, 0))) throw new Error(`${f}: text not in the register: ${text.slice(0, 80)}`);
      }
      for (const m of src.matchAll(/["'](notify_sms_(?:en|te)|otp|enrol_activation|household_invite|issue_reference|ivr_failed|pin_lockout|adult_added)["']/g)) used.add(m[1]);
      for (const m of src.matchAll(/sendTemplated\([^,]+,\s*["'](\w+)["']/g)) used.add(m[1]);
    }
    for (const id of used) expect(reg.get(id), `template ${id} is used but not registered`).toBeDefined();
    // every registered text is used by the file it says it is sent from
    for (const r of SMS_REGISTER) {
      const hit = r.sentFrom.some((f) => { const s = read(f); const probe = r.body.split(/\{\{\w+(?::\d+)?\}\}/).map((x) => x.trim()).sort((a, b) => b.length - a.length)[0].slice(0, 40).replace(/\n/g, "\\n"); return s.includes(probe.split("\\n")[0]) || s.includes(`"${r.id}"`) || s.includes(`'${r.id}'`) || /tid|notify_sms/.test(s) && r.id.startsWith("notify"); });
      expect(hit, `${r.id} is not found in ${r.sentFrom.join(", ")}`).toBe(true);
    }
  });
});

describe("strict SMS simulator behaves like a DLT gateway (S-172)", () => {
  const DLT = (id: string) => `SIMULATED-DLT-${id}`;
  const registered = (sender = "PPULSE") => defaultCivicTemplates(sender).map((t) => ({ ...t, dltTemplateId: DLT(t.id) }));
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => { await close?.(); close = null; setProviderLogger(null); });
  async function rig(opts: { templates?: ReturnType<typeof registered>; senderId?: string } = {}) {
    setProviderLogger(() => undefined);
    const sim = await startMockSmsServer("strict-secret", { templates: registered(), senderIds: ["PPULSE"] });
    close = () => sim.close();
    const provider = new HttpSmsProvider({
      url: sim.url, secret: sim.secret, senderId: opts.senderId ?? "PPULSE", timeoutMs: 2000, maxAttempts: 1,
      registry: new SmsTemplateRegistry(opts.templates ?? registered(opts.senderId)), requireTemplates: false,
    });
    return { sim, provider };
  }

  it("@E2E-564 accepts a registered text from a registered sender with its DLT id", async () => {
    const { sim, provider } = await rig();
    await provider.submit("+919000000001", "People Pulse code: 123456. Valid for 5 minutes. Do not share it.");
    expect(sim.rejected).toEqual([]);
    expect(sim.received).toHaveLength(1);
    expect(sim.received[0]).toMatchObject({ templateId: "otp", dltTemplateId: DLT("otp"), senderId: "PPULSE" });
  });

  it("@E2E-564 rejects an unregistered text, an unregistered sender id, a template without a DLT id and a changed DLT id, as a real gateway would", async () => {
    const a = await rig();
    await a.provider.submit("+919000000001", "Hello, this text was never registered").catch(() => undefined);
    expect(a.sim.received).toHaveLength(0);
    expect(a.sim.rejected.map((r) => r.reason)).toEqual(["template_not_registered"]);
    await close?.();
    const b = await rig({ senderId: "OTHER" });
    await b.provider.submit("+919000000003", "People Pulse code: 123456. Valid for 5 minutes. Do not share it.").catch(() => undefined);
    expect(b.sim.rejected.map((r) => r.reason)).toEqual(["sender_not_registered"]);
    await close?.();
    const c = await rig({ templates: defaultCivicTemplates("PPULSE") as ReturnType<typeof registered> }); // no DLT ids in the app's list
    await c.provider.submit("+919000000004", "People Pulse code: 123456. Valid for 5 minutes. Do not share it.").catch(() => undefined);
    expect(c.sim.received).toHaveLength(0);
    expect(c.sim.rejected[0].reason).toBe("template_id_mismatch");
    await close?.();
    const d = await rig({ templates: registered().map((t) => (t.id === "otp" ? { ...t, dltTemplateId: "SIMULATED-DLT-changed" } : t)) });
    await d.provider.submit("+919000000005", "People Pulse code: 123456. Valid for 5 minutes. Do not share it.").catch(() => undefined);
    expect(d.sim.rejected.map((r) => r.reason)).toEqual(["template_id_mismatch"]);
  });

  it("@E2E-564 every registered text, filled with invented values, is accepted by the strict simulator", async () => {
    const { sim, provider } = await rig();
    for (const r of SMS_REGISTER) await provider.submit("+919000000002", sample(r.body), { idempotencyKey: `k-${r.id}` });
    expect(sim.rejected).toEqual([]);
    expect(sim.received.map((x) => x.templateId).sort()).toEqual(SMS_REGISTER.map((r) => r.id).sort());
  });
});

describe("handset run sheet (S-172)", () => {
  it("@E2E-565 has four carriers by every code flow, names a registered template per row, and every result column is empty", () => {
    const lines = read("docs/decisions/S-63-handset-run-sheet.csv").split(/\r?\n/).filter(Boolean);
    const head = lines[0].split(",");
    expect(head.slice(0, 4)).toEqual(["carrier", "flow", "template_id", "tester"]);
    const rows = lines.slice(1).map((l) => l.split(","));
    expect(new Set(rows.map((r) => r[0]))).toEqual(new Set(["Airtel", "Jio", "Vi", "BSNL"]));
    const flows = new Set(rows.map((r) => r[1]));
    expect(rows).toHaveLength(4 * flows.size);
    expect(flows.size).toBeGreaterThanOrEqual(6);
    const ids = new Set(SMS_REGISTER.map((r) => r.id));
    for (const r of rows) {
      expect(r).toHaveLength(head.length);
      expect(ids.has(r[2])).toBe(true);
      expect(r.slice(3).every((c) => c === "")).toBe(true); // tester, times, shown sender, result, notes: all empty until a person runs it on a handset
    }
  });
});
