import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startVendorIntelSim, VENDOR_SIM_MAPPING, type VendorIntelSim } from "../../../server/civic/providers/mock/vendorIntelServer";
import { checkIntelMapping, loadIntelMappingFile, parseIntelMapping } from "../../../server/civic/providers/intelMappingFile";
import { GenericHttpNumberIntel } from "../../../server/civic/providers/numberintelHttp";
import { isRealEndpoint, runIntelTrial } from "../../../server/civic/providers/tools/intelTrial";
import { setProviderLogger } from "../../../server/civic/providers/util";

/** S-173: checked mapping file, trial runner (counts only), and the refusal of a real endpoint without a consent record. Simulator only; the numbers are obviously invented (+91 90000 000xx). */
const root = path.resolve(__dirname, "../../..");
const MAP = path.join(root, "server/civic/providers/config/numberintel-mapping.SIMULATOR.json");
let sim: VendorIntelSim;
let dir: string;
beforeAll(async () => { sim = await startVendorIntelSim(); dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dev3-intel-")); });
afterAll(async () => { await sim.close(); fs.rmSync(dir, { recursive: true, force: true }); });
afterEach(() => setProviderLogger(null));
const NUMS = Array.from({ length: 6 }, (_, i) => `+91900000000${i + 1}`);
const write = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const trial = (argv: string[], env: NodeJS.ProcessEnv = { CIVIC_NUMINTEL_API_KEY: sim.apiKey }) => {
  const out: string[] = [];
  return runIntelTrial({ argv, env, out: (s) => out.push(s) }).then((res) => ({ res, text: out.join("\n") }));
};

describe("number-intelligence mapping file (S-173)", () => {
  it("@E2E-567 the simulator mapping file is valid, equals the in-code simulator mapping, and drives the adapter against the vendor simulator", async () => {
    const raw = JSON.parse(fs.readFileSync(MAP, "utf8"));
    expect(checkIntelMapping(raw)).toEqual([]);
    const loaded = loadIntelMappingFile(MAP);
    expect(loaded.confirmed).toBe(false); // nobody has checked it against a real vendor's documents
    expect(loaded.mapping).toEqual(VENDOR_SIM_MAPPING);
    sim.answers.set("+919000000901", { type: "VOIP", circle: "AP", ported: false, recycled: true, days: 5, confidence: 0.9 });
    const intel = new GenericHttpNumberIntel({ url: sim.url, apiKey: sim.apiKey, mapping: loaded.mapping, cacheTtlMs: 0 });
    expect(await intel.lookup("+919000000901")).toMatchObject({ lineType: "voip", recycled: true, risk: "high", source: "vendor" });
  });

  it("@E2E-567 a wrong mapping is named: unknown field, bad path, unmapped line type, personal data in constants, missing map, bad header", () => {
    const good = JSON.parse(fs.readFileSync(MAP, "utf8"));
    const bad = (patch: (m: any) => void) => { const m = structuredClone(good); patch(m); return checkIntelMapping(m).join(" | "); };
    expect(bad((m) => { m.surprise = 1; })).toMatch(/unknown field "surprise"/);
    expect(bad((m) => { m.response.lineType = "data..type"; })).toMatch(/response.lineType is not a dot path/);
    expect(bad((m) => { m.response.lineTypeMap.PREPAID = "prepaid"; })).toMatch(/not one of/);
    expect(bad((m) => { m.response.lineTypeMap.prepaid = "mobile_prepaid"; })).toMatch(/differ only in letter case/);
    expect(bad((m) => { delete m.response.lineTypeMap; })).toMatch(/lineTypeMap is required/);
    expect(bad((m) => { delete m.response.lineType; })).toMatch(/lineType .* is required/);
    expect(bad((m) => { m.extraBody = { customer_phone: "x" }; })).toMatch(/personal data or a secret/);
    expect(bad((m) => { m.apiKeyHeader = "x api key"; })).toMatch(/header name/);
    expect(bad((m) => { m.confirmedAgainstVendorDocs = "yes"; })).toMatch(/true or false/);
    expect(checkIntelMapping(null)).toHaveLength(1);
    expect(() => parseIntelMapping({})).toThrow(/not valid/);
    expect(() => loadIntelMappingFile(path.join(dir, "missing.json"))).toThrow(/could not be read/);
  });
});

describe("number-intelligence trial runner (S-173)", () => {
  it("@E2E-568 the report has counts only: no number, no per-number row; and it is headed SIMULATED for the local simulator", async () => {
    sim.answers.clear();
    sim.answers.set(NUMS[0], { type: "VOIP", circle: "AP", ported: false, recycled: false, days: 900, confidence: 0.9 });
    sim.answers.set(NUMS[1], { type: "PREPAID", circle: "TS", ported: true, recycled: false, days: 900, confidence: 0.9 });
    sim.answers.set(NUMS[2], { type: "PREPAID", circle: "TS", ported: false, recycled: true, days: 900, confidence: 0.9 });
    const numbers = write("numbers.txt", `# invented numbers\n${NUMS.join("\n")}\n${NUMS[0]}\n`);
    const reportFile = path.join(dir, "SIMULATED-trial-report.md");
    const { res, text } = await trial(["--url", sim.url, "--mapping-file", MAP, "--numbers-file", numbers, "--report", reportFile]);
    expect(res.exitCode).toBe(0);
    expect(res.counts).toMatchObject({ total: 6, answered: 6, unknownOrFailed: 0, recycled: 1, portedRecently: 1 });
    expect(res.counts!.lineType).toMatchObject({ voip: 1, mobile_prepaid: 2, mobile_postpaid: 3 });
    const written = fs.readFileSync(reportFile, "utf8");
    expect(written.split("\n")[0]).toMatch(/^# SIMULATED /);
    for (const n of NUMS) { expect(written).not.toContain(n); expect(text).not.toContain(n); expect(written).not.toContain(n.slice(3)); }
    expect(written + text).not.toMatch(/\bAP\b|\bTS\b/); // no carrier circle either
    expect(written + text).not.toContain(sim.apiKey);
    // a vendor that is down gives counts of unknowns, not a crash and not numbers
    sim.mode = "error500";
    try {
      const down = await trial(["--url", sim.url, "--mapping-file", MAP, "--numbers-file", numbers]);
      expect(down.res.counts).toMatchObject({ total: 6, answered: 0, unknownOrFailed: 6 });
    } finally { sim.mode = "ok"; }
  });

  it("@E2E-568 refuses a bad numbers file, an unsafe place for it, a missing key, a non-simulated report name for the simulator, and an oversized list", async () => {
    const ok = write("ok.txt", NUMS.join("\n"));
    const base = ["--url", sim.url, "--mapping-file", MAP];
    expect((await trial([...base, "--numbers-file", write("bad.txt", "12345\n")])).res.refusal).toMatch(/not an E.164/);
    expect((await trial([...base, "--numbers-file", write("empty.txt", "# nothing\n")])).res.refusal).toMatch(/no numbers/);
    expect((await trial([...base, "--numbers-file", write("big.txt", Array.from({ length: 201 }, (_, i) => `+9190000${String(10000 + i)}`).join("\n"))])).res.refusal).toMatch(/more than/);
    expect((await trial([...base, "--numbers-file", path.join(root, "package.json")])).res.refusal).toMatch(/outside the repository/);
    expect((await trial([...base, "--numbers-file", ok], {})).res.refusal).toMatch(/API key variable/);
    expect((await trial([...base, "--numbers-file", ok, "--report", path.join(dir, "plain.md")])).res.refusal).toMatch(/SIMULATED in its file name/);
    expect((await trial([...base, "--numbers-file", ok, "--nonsense", "x"])).res.refusal).toMatch(/unknown option/);
  });

  it("@E2E-569 refuses a real endpoint unless a consent record is named, exists outside the repository and is not empty; and unless the mapping was confirmed by a person", async () => {
    expect(isRealEndpoint("https://vendor.example.org/lookup")).toBe(true);
    expect(isRealEndpoint("http://127.0.0.1:9/x")).toBe(false);
    expect(isRealEndpoint("http://localhost:9/x")).toBe(false);
    expect(isRealEndpoint("not a url")).toBe(true);
    const numbers = write("real-numbers.txt", NUMS.join("\n"));
    const REAL = "https://vendor.example.org/lookup";
    const env = { CIVIC_NUMINTEL_API_KEY: "simulated-key-not-real" };
    const calls: string[] = [];
    const fetchImpl = async (_u: string, i: { body: string }) => { calls.push(i.body); return { status: 200, text: async () => "{}" }; };
    const run = (argv: string[]) => { const out: string[] = []; return runIntelTrial({ argv, env, out: (s) => out.push(s), fetchImpl: fetchImpl as never }); };
    const base = ["--url", REAL, "--mapping-file", MAP, "--numbers-file", numbers];
    expect((await run(base)).refusal).toMatch(/no consent record is named/);
    expect((await run([...base, "--consent-record", path.join(dir, "nope.txt")])).refusal).toMatch(/does not exist/);
    expect((await run([...base, "--consent-record", write("empty-consent.txt", "")])).refusal).toMatch(/empty/);
    expect((await run([...base, "--consent-record", path.join(root, "package.json")])).refusal).toMatch(/outside the repository/);
    // a record is named and real, but the mapping file was never confirmed by a person: still refused
    expect((await run([...base, "--consent-record", write("consent.txt", "SYNTHETIC consent record for the test")])).refusal).toMatch(/confirmedAgainstVendorDocs/);
    expect(calls).toHaveLength(0); // not one request left the runner in any refusal
    // with a confirmed mapping and a consent record it proceeds (to a stand-in fetch, never the network); the report names only a fingerprint
    const confirmed = write("confirmed-map.json", JSON.stringify({ ...JSON.parse(fs.readFileSync(MAP, "utf8")), confirmedAgainstVendorDocs: true }));
    const out: string[] = [];
    const res = await runIntelTrial({ argv: ["--url", REAL, "--mapping-file", confirmed, "--numbers-file", numbers, "--consent-record", path.join(dir, "consent.txt")], env, out: (s) => out.push(s), fetchImpl: fetchImpl as never });
    expect(res.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(res.report).toMatch(/fingerprint [0-9a-f]{12}/);
    expect(res.report).not.toContain("SYNTHETIC consent record");
    expect(res.report!.split("\n")[0]).not.toMatch(/SIMULATED/); // a real-endpoint report is not labelled simulated: it would be real
  });
});

describe("the two drafts for the owner (S-173)", () => {
  it("@E2E-570 both drafts carry the heading 'DRAFT, not reviewed by counsel, not approved' first, and leave the vendor and signatures blank", () => {
    for (const f of ["NUMBER_INTEL_CONSENT_FORM.DRAFT.md", "NUMBER_INTEL_DPA_POINTS.DRAFT.md"]) {
      const lines = fs.readFileSync(path.join(root, "docs/providers", f), "utf8").split(/\r?\n/);
      expect(lines[0]).toBe("# DRAFT, not reviewed by counsel, not approved");
      const text = lines.join("\n");
      expect(text).toMatch(/not been (read|reviewed)/);
      expect(text).not.toMatch(/\+91\s?\d{5}/); // no number
    }
    expect(fs.readFileSync(path.join(root, "docs/providers/NUMBER_INTEL_CONSENT_FORM.DRAFT.md"), "utf8")).toMatch(/Signature or other way of agreeing: _+/);
  });
});
