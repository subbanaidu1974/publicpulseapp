import { describe, expect, it } from "vitest";
import { checkMailDomain, formatMailDnsReport, type DnsResolver } from "../../../server/civic/providers/tools/mailDns";
import { runMailDnsCheck } from "../../../server/civic/providers/tools/mailDnsCheck";
import { MAX_ADDRESSES, REAL_SEND_FLAG, runDeliverability } from "../../../server/civic/providers/tools/mailDeliverability";
import type { FetchLike } from "../../../server/civic/providers/util";

/** SYNTHETIC stand-in for DNS: a table of names to TXT records. Nothing here asks a real DNS server. Domains are the reserved example names. */
const KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA" + "A".repeat(220) + "IDAQAB";
function table(rows: Record<string, string[] | "fault">): DnsResolver {
  return {
    async resolveTxt(name) {
      const v = rows[name.toLowerCase()];
      if (v === "fault") throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
      if (!v) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      return v.map((r) => r.match(/.{1,255}/g) ?? [""]); // long records arrive split in strings, as real DNS does
    },
  };
}
const GOOD = {
  "example.test": ["v=spf1 include:spf.vendor.example -all", "google-site-verification=abc"],
  "_dmarc.example.test": ["v=DMARC1; p=quarantine; rua=mailto:reports@example.test"],
  "k1._domainkey.example.test": [`v=DKIM1; k=rsa; p=${KEY}`],
};

describe("mail DNS check against a stand-in resolver (S-179)", () => {
  it("@E2E-556 good records are all ok", async () => {
    const r = await checkMailDomain("Example.test.", table(GOOD), { dkimSelectors: ["k1"], requiredSpfInclude: "spf.vendor.example" });
    expect(r.spf.status).toBe("ok"); expect(r.dmarc.status).toBe("ok"); expect(r.dkim[0].finding.status).toBe("ok");
    expect(r.allOk).toBe(true);
    expect(formatMailDnsReport(r)).toContain("all records are present");
  });

  it("@E2E-556 missing records are reported as missing, and a domain with no records at all is not ready", async () => {
    const r = await checkMailDomain("example.test", table({}), { dkimSelectors: ["k1"] });
    expect([r.spf.status, r.dmarc.status, r.dkim[0].finding.status]).toEqual(["missing", "missing", "missing"]);
    expect(r.allOk).toBe(false);
    const some = await checkMailDomain("example.test", table({ "example.test": ["something else"] }));
    expect(some.spf.status).toBe("missing");
    expect(some.dkimChecked).toBe(false); // no selector given: said so, not guessed
    expect(some.allOk).toBe(false);
  });

  it("@E2E-556 malformed records are named: two SPF records, a misplaced all, an unknown term, too many lookups, a bad DMARC policy, a revoked DKIM key", async () => {
    const two = await checkMailDomain("example.test", table({ "example.test": ["v=spf1 -all", "v=spf1 ~all"] }));
    expect(two.spf.status).toBe("malformed"); expect(two.spf.problems.join()).toMatch(/exactly one/);
    const mid = await checkMailDomain("example.test", table({ "example.test": ["v=spf1 -all include:x.example"] }));
    expect(mid.spf.status).toBe("malformed"); expect(mid.spf.problems.join()).toMatch(/not last/);
    const junk = await checkMailDomain("example.test", table({ "example.test": ["v=spf1 bogus:thing -all"] }));
    expect(junk.spf.status).toBe("malformed");
    const many = await checkMailDomain("example.test", table({ "example.test": [`v=spf1 ${Array.from({ length: 11 }, (_, i) => `include:h${i}.example`).join(" ")} -all`] }));
    expect(many.spf.status).toBe("malformed"); expect(many.spf.problems.join()).toMatch(/more than 10/);
    const d = await checkMailDomain("example.test", table({ ...GOOD, "_dmarc.example.test": ["v=DMARC1; p=sometimes"] }), { dkimSelectors: ["k1"] });
    expect(d.dmarc.status).toBe("malformed");
    const nop = await checkMailDomain("example.test", table({ ...GOOD, "_dmarc.example.test": ["v=DMARC1; rua=mailto:a@example.test"] }));
    expect(nop.dmarc.problems.join()).toMatch(/p= policy tag is missing/);
    const rua = await checkMailDomain("example.test", table({ ...GOOD, "_dmarc.example.test": ["v=DMARC1; p=none; rua=http://x"] }));
    expect(rua.dmarc.status).toBe("malformed");
    const rev = await checkMailDomain("example.test", table({ ...GOOD, "k1._domainkey.example.test": ["v=DKIM1; k=rsa; p="] }), { dkimSelectors: ["k1"] });
    expect(rev.dkim[0].finding.status).toBe("malformed"); expect(rev.dkim[0].finding.problems.join()).toMatch(/revoked/);
    const notb64 = await checkMailDomain("example.test", table({ ...GOOD, "k1._domainkey.example.test": ["v=DKIM1; p=%%%"] }), { dkimSelectors: ["k1"] });
    expect(notb64.dkim[0].finding.status).toBe("malformed");
  });

  it("@E2E-556 weak but valid records are warnings, not ok: +all, p=none, a test-mode or short key, a vendor include that is absent", async () => {
    const r = await checkMailDomain("example.test", table({
      "example.test": ["v=spf1 +all"], "_dmarc.example.test": ["v=DMARC1; p=none; rua=mailto:r@example.test"], "k1._domainkey.example.test": [`v=DKIM1; t=y; p=${KEY}`], "k2._domainkey.example.test": ["v=DKIM1; p=QUJD"],
    }), { dkimSelectors: ["k1", "k2"], requiredSpfInclude: "spf.vendor.example" });
    expect(r.spf.status).toBe("warn"); expect(r.spf.problems.join()).toMatch(/lets any server/);
    expect(r.dmarc.status).toBe("warn");
    expect(r.dkim.map((d) => d.finding.status)).toEqual(["warn", "warn"]);
    expect(r.allOk).toBe(false);
  });

  it("@E2E-556 a resolver fault is an error, never 'missing'; bad names are refused; the command exit codes follow the result", async () => {
    await expect(checkMailDomain("example.test", table({ "example.test": "fault" }))).rejects.toThrow(/timeout/);
    await expect(checkMailDomain("not a domain", table({}))).rejects.toThrow(/domain/);
    await expect(checkMailDomain("example.test", table({}), { dkimSelectors: ["bad selector!"] })).rejects.toThrow(/selector/);
    const lines: string[] = [];
    expect(await runMailDnsCheck(["example.test", "--selector", "k1", "--spf-include", "spf.vendor.example"], table(GOOD), (s) => lines.push(s))).toBe(0);
    expect(await runMailDnsCheck(["example.test", "--json"], table({}), (s) => lines.push(s))).toBe(1);
    expect(JSON.parse(lines[lines.length - 1]).spf.status).toBe("missing");
    expect(await runMailDnsCheck([], table({}), (s) => lines.push(s))).toBe(2);
    expect(await runMailDnsCheck(["example.test", "--bogus"], table({}), (s) => lines.push(s))).toBe(2);
    expect(await runMailDnsCheck(["example.test"], table({ "example.test": "fault" }), (s) => lines.push(s))).toBe(2);
  });
});

describe("deliverability test command (S-179)", () => {
  const env = { CIVIC_BREVO_API_KEY: "simulated-key-not-real", CIVIC_BREVO_SENDER_EMAIL: "noreply@example.test" };
  const calls: string[] = [];
  const fake: FetchLike = async (_u, init) => { calls.push(init.body); return { status: 201, text: async () => "{}" }; };
  const run = (argv: string[], e: NodeJS.ProcessEnv = env, extra: { fetchImpl?: FetchLike; readFile?: (p: string) => string } = { fetchImpl: fake }) => {
    const out: string[] = [];
    return runDeliverability({ argv, env: e, out: (s) => out.push(s), ...extra }).then((res) => ({ res, text: out.join("\n") }));
  };

  it("@E2E-557 refuses without the flag, without the key or sender, or without an address list, and sends nothing", async () => {
    calls.length = 0;
    const noFlag = await run(["--to", "owner@example.test"]);
    expect(noFlag.res).toMatchObject({ exitCode: 2, sent: 0 }); expect(noFlag.res.refusal).toMatch(/flag/);
    const noKey = await run([REAL_SEND_FLAG, "--to", "owner@example.test"], { CIVIC_BREVO_SENDER_EMAIL: "noreply@example.test" });
    expect(noKey.res.refusal).toMatch(/CIVIC_BREVO_API_KEY/);
    const noSender = await run([REAL_SEND_FLAG, "--to", "owner@example.test"], { CIVIC_BREVO_API_KEY: "k" });
    expect(noSender.res.refusal).toMatch(/SENDER/);
    const noList = await run([REAL_SEND_FLAG]);
    expect(noList.res.refusal).toMatch(/no address list/);
    const emptyFile = await run([REAL_SEND_FLAG, "--to-file", "x.txt"], env, { fetchImpl: fake, readFile: () => "# comment only\n\n" });
    expect(emptyFile.res.refusal).toMatch(/no address list/);
    const badFile = await run([REAL_SEND_FLAG, "--to-file", "x.txt"], env, { fetchImpl: fake, readFile: () => { throw new Error("nope"); } });
    expect(badFile.res.refusal).toMatch(/could not be read/);
    expect((await run([REAL_SEND_FLAG, "--to", "not-an-address"])).res.refusal).toMatch(/not a plain/);
    expect((await run([REAL_SEND_FLAG, "--to", "a@example.test,b@example.test"])).res.refusal).toMatch(/not a plain/);
    const tooMany = Array.from({ length: MAX_ADDRESSES + 1 }, (_, i) => ["--to", `p${i}@example.test`]).flat();
    expect((await run([REAL_SEND_FLAG, ...tooMany])).res.refusal).toMatch(/more than/);
    expect((await run([REAL_SEND_FLAG, "--everyone", "--to", "a@example.test"])).res.refusal).toMatch(/unknown option/);
    expect(calls).toHaveLength(0); // not one request was made by any refusal
  });

  it("@E2E-557 with the flag, the key and a list it sends one message per listed address only, and the report holds counts, not addresses or the key", async () => {
    calls.length = 0;
    const r = await run([REAL_SEND_FLAG, "--to", "Owner@example.test", "--to", "owner@example.test", "--to-file", "list.txt"], env, { fetchImpl: fake, readFile: () => "# owner supplied\nsecond@example.test\n" });
    expect(r.res).toMatchObject({ exitCode: 0, sent: 2, failed: 0 });
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => JSON.parse(c).to[0].email).sort()).toEqual(["owner@example.test", "second@example.test"]);
    expect(r.text).toMatch(/^SIMULATED deliverability test report/);
    expect(r.text).not.toMatch(/example\.test|simulated-key/);
    const down = await run([REAL_SEND_FLAG, "--to", "owner@example.test"], env, { fetchImpl: async () => ({ status: 500, text: async () => "{}" }) });
    expect(down.res).toMatchObject({ exitCode: 1, sent: 0, failed: 1 });
    expect(down.text).toContain("http 500");
  });
});
