/** S-204 intake folder. Every file here is invented sample data in temp folders; the real data/ folder is never written. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { validatePanchayatFile } from "../../src/lib/panchayat";
import type { PanchayatFile } from "../../src/lib/panchayat";
import { validateApproval } from "../../pipeline/panchayat/approvals";
import { hashOf, runIntake } from "../../pipeline/panchayat/intake";

const REPO = resolve(__dirname, "../..");
const tmps: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "pp-intake-test-")); tmps.push(d); return d; };
afterAll(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const put = (p: string, v: unknown) => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
const LICENCE = { name: "Test licence", status: "open", constraints: [], attribution: "Test", needsDecision: false, evidence: "invented for tests" };

const CSV = [
  "Panchayat,District,Mandal,Code,Seats,Unopposed",
  "Alpha,Adilabad,Tamsi,195677,8,Y",
  "Beta,Adilabad,Tamsi,,10,N",
].join("\r\n") + "\r\n";
const MAPPING = {
  schema: 1, format: "csv", state: "TG",
  election: { id: "tg-gp-sample", level: "gp", year: 2025, period: "2025-12", caveats: ["Sample."] },
  columns: { name: "Panchayat", district: "District", mandal: "Mandal", lgdCode: "Code", posts: "Seats", unopposed: "Unopposed" },
  values: { unopposed: { Y: true, N: false } },
};
const entry = (sha256: string, over: Record<string, unknown> = {}) => ({
  id: "intake-sample", file: "saved.csv", state: "TG", sha256, publisher: "SAMPLE publisher (test)", licenceKey: "test-licence", licence: "test", terms: "invented for tests",
  quality: "secondary", approvedBy: "test", approvedOn: "2026-01-02", retrieved: "2026-01-03", ...over,
});

/** A throwaway repository root with an intake folder holding one saved file and, optionally, the owner's approval. */
function setup(approvals?: (sha: string) => unknown[]) {
  const root = tmp();
  for (const d of ["data/reference/panchayat", "data/generated", "data/panchayat-intake", "docs"]) mkdirSync(join(root, d), { recursive: true });
  put(join(root, "data/reference/licences.json"), { schema: 1, asOf: "2026-01-01", disclaimer: "test", licences: { "test-licence": LICENCE, "project-derived": LICENCE, "wikidata-cc0": LICENCE, "wikimedia-cc-by-sa": LICENCE } });
  put(join(root, "data/reference/parties.json"), { parties: [] });
  put(join(root, "data/reference/panchayat/approved-sources.json"), { schema: 1, approvals: [] });
  writeFileSync(join(root, "data/panchayat-intake/saved.csv"), CSV);
  const sha = hashOf(root, "saved.csv");
  if (approvals) put(join(root, "data/panchayat-intake/approval.json"), { schema: 1, approvals: approvals(sha) });
  const mappingPath = join(tmp(), "mapping.json"); put(mappingPath, MAPPING);
  return { root, sha, mappingPath, outDir: tmp() };
}
const committed = (root: string) => JSON.parse(readFileSync(join(root, "data/reference/panchayat/approved-sources.json"), "utf8")) as { approvals: { id: string }[] };

describe("@E2E-587 a file with the owner's approval is imported with one command", () => {
  it("files the approval, imports the rows and writes a valid units file", async () => {
    const s = setup((sha) => [entry(sha)]);
    const r = await runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir });
    expect(r.rows).toBe(2);
    expect(r.approval).toBe("intake-sample");
    const file = JSON.parse(readFileSync(join(s.outDir, "units-TG.json"), "utf8")) as PanchayatFile;
    expect(validatePanchayatFile(file, "TG")).toEqual([]);
    expect(file.source.url).toBe(`urn:sha256:${s.sha}`);
    expect(committed(s.root).approvals.map((a) => a.id)).toEqual(["intake-sample"]);
    expect(JSON.stringify(committed(s.root))).not.toContain('"file"');
  });
  it("a dry run files nothing and writes nothing", async () => {
    const s = setup((sha) => [entry(sha)]);
    const r = await runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir, dryRun: true });
    expect(r.written).toBeNull();
    expect(committed(s.root).approvals).toEqual([]);
    expect(existsSync(join(s.outDir, "units-TG.json"))).toBe(false);
    expect(existsSync(join(s.root, "data/panchayat-intake/.dry-run-approvals.json"))).toBe(false);
  });
});

describe("@E2E-588 a file with no approval is refused", () => {
  it("refuses when there is no approval file at all", async () => {
    const s = setup();
    await expect(runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/has no approval/);
    expect(existsSync(join(s.outDir, "units-TG.json"))).toBe(false);
    expect(committed(s.root).approvals).toEqual([]);
  });
  it("refuses the blank template as it is committed, and a file that is not in the folder", async () => {
    const s = setup();
    writeFileSync(join(s.root, "data/panchayat-intake/approval.json"), readFileSync(join(REPO, "data/panchayat-intake/approval.template.json")));
    await expect(runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/no approval/);
    await expect(runIntake({ file: "missing.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/does not exist/);
    // a path is reduced to its name: nothing outside the intake folder is read
    await expect(runIntake({ file: "../licences.json", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/does not exist/);
  });
  it("refuses an approval that is incomplete", async () => {
    const s = setup((sha) => [entry(sha, { approvedBy: "" })]);
    await expect(runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/approvedBy is required/);
  });
  it("the committed template is blank: no field is filled in and it would not pass as an approval", () => {
    const t = JSON.parse(readFileSync(join(REPO, "data/panchayat-intake/approval.template.json"), "utf8")) as { approvals: Record<string, string>[] };
    expect(t.approvals.every((a) => Object.values(a).every((v) => v === ""))).toBe(true);
    expect(validateApproval(t.approvals[0]).length).toBeGreaterThan(0);
  });
});

describe("@E2E-589 an approval that names a different file hash is refused", () => {
  it("an old approval of another file does not cover this file", async () => {
    const s = setup((sha) => [entry("0".repeat(64)), entry(sha, { id: "other", file: "other.csv" })]);
    await expect(runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/for a file named other.csv/);
  });
  it("names both hashes and imports nothing", async () => {
    const s = setup(() => [entry("1".repeat(64))]);
    const err = await runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/names a different file hash/);
    expect((err as Error).message).toContain("1".repeat(64));
    expect((err as Error).message).toContain(s.sha);
    expect(existsSync(join(s.outDir, "units-TG.json"))).toBe(false);
    expect(committed(s.root).approvals).toEqual([]);
  });
  it("refuses an approval of this hash that was written for another file name", async () => {
    const s = setup((sha) => [entry(sha, { file: "other.csv" })]);
    await expect(runIntake({ file: "saved.csv", mappingPath: s.mappingPath, root: s.root, outDir: s.outDir })).rejects.toThrow(/for a file named other.csv/);
  });
});
