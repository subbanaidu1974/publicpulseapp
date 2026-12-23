/**
 * S-212 panchayat import pipeline. Every input here is invented sample data written to temp folders; fetches go only to a stub server on 127.0.0.1.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { validatePanchayatFile } from "../../src/lib/panchayat";
import type { PanchayatFile } from "../../src/lib/panchayat";
import { verifyManifest } from "../../pipeline/manifest";
import { loadApprovals, sha256Hex, validateApproval } from "../../pipeline/panchayat/approvals";
import type { Approval } from "../../pipeline/panchayat/approvals";
import { USER_AGENT, fetchApproved, robotsVerdict } from "../../pipeline/panchayat/fetch";
import { validateMapping } from "../../pipeline/panchayat/mapping";
import type { PanchayatMapping } from "../../pipeline/panchayat/mapping";
import { runPanchayatPipeline } from "../../pipeline/panchayat/run";

const REPO = resolve(__dirname, "../..");
const tmps: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "pp-pn-test-")); tmps.push(d); return d; };
afterAll(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const put = (p: string, v: unknown) => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));

const LICENCE = { name: "Test licence", status: "open", constraints: [], attribution: "Test", needsDecision: false, evidence: "invented for tests" };

/** A throwaway repository root with just the files the pipeline reads and writes. */
function tempRoot(approvals: Partial<Approval>[] = []) {
  const root = tmp();
  mkdirSync(join(root, "data/reference/panchayat"), { recursive: true });
  mkdirSync(join(root, "data/generated"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  put(join(root, "data/reference/licences.json"), { schema: 1, asOf: "2026-01-01", disclaimer: "test", licences: { "test-licence": LICENCE, "project-derived": LICENCE, "wikidata-cc0": LICENCE, "wikimedia-cc-by-sa": LICENCE } });
  put(join(root, "data/reference/parties.json"), { parties: [] });
  put(join(root, "data/reference/panchayat/approved-sources.json"), { schema: 1, approvals });
  return root;
}

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "t1", state: "TG", publisher: "SAMPLE publisher (test)", licenceKey: "test-licence", licence: "test", terms: "invented for tests", quality: "secondary",
  approvedBy: "test", approvedOn: "2026-01-02", retrieved: "2026-01-03", ...over,
});

const CSV = [
  "Panchayat,District,Mandal,Code,Seats,Unopposed,Turnout,Sarpanch,Backed by,Category,Women",
  "Alpha,Adilabad,Tamsi,195677,8,Y,,SAMPLE A,,SC,Yes",
  "\"Beta, North\",Adilabad,Tamsi,,\"1,0\",N,81.5%,SAMPLE B,Sample Party,General,No",
  "Gamma,Adilabad,Jainath,,6,,,,,,",
].join("\r\n") + "\r\n";

const mapping = (over: Partial<PanchayatMapping> = {}): PanchayatMapping => ({
  schema: 1, format: "csv", state: "TG",
  election: { id: "tg-gp-test", level: "gp", year: 2025, period: "2025-12", caveats: ["Sample."] },
  columns: { name: "Panchayat", district: "District", mandal: "Mandal", lgdCode: "Code", posts: "Seats", unopposed: "Unopposed", turnoutPct: "Turnout", winnerName: "Sarpanch", partyBacked: "Backed by", reservationCategory: "Category", reservationWomen: "Women" },
  values: { unopposed: { Y: true, N: false }, reservationCategory: { SC: "SC", General: "GEN" }, reservationWomen: { Yes: true, No: false } },
  ...over,
});

/** Writes input and mapping to a temp folder; returns paths and the input's hash. */
function files(input: string | Buffer, m: PanchayatMapping, name = "input.csv") {
  const dir = tmp();
  writeFileSync(join(dir, name), input);
  put(join(dir, "mapping.json"), m);
  return { inputPath: join(dir, name), mappingPath: join(dir, "mapping.json"), sha256: sha256Hex(readFileSync(join(dir, name))) };
}

/** A minimal two-column-and-up .xlsx with inline strings, deflated, as the streaming reader expects. */
function miniXlsx(rows: string[][]): Buffer {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const col = (i: number) => String.fromCharCode(65 + i);
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>${rows.map((r, ri) =>
    `<row r="${ri + 1}">${r.map((v, ci) => (v === "" ? `<c r="${col(ci)}${ri + 1}"/>` : `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join("")}</row>`).join("")}</sheetData></worksheet>`;
  const entries: [string, string][] = [
    ["xl/workbook.xml", `<workbook><sheets><sheet name="Results" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", sheet],
  ];
  const parts: Buffer[] = [], central: Buffer[] = [];
  let off = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, "utf8"), comp = deflateRawSync(data), nm = Buffer.from(name), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    parts.push(lh, nm, comp);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

describe("@E2E-380 panchayat pipeline accepts an approved file", () => {
  it("the committed approvals list holds only what the owner approved, never a sample, each with a registered licence", () => {
    const list = loadApprovals(join(REPO, "data/reference/panchayat/approved-sources.json"));
    const licences = json(join(REPO, "data/reference/licences.json")) as { licences: Record<string, unknown> };
    expect(list.map((a) => a.id)).toEqual(["tg-gp-2019", "tg-gp-2025"]);
    for (const a of list) {
      expect(a.fixture, a.id).not.toBe(true);
      expect(a.approvedBy, a.id).toMatch(/owner/);
      expect(Object.keys(licences.licences), a.id).toContain(a.licenceKey);
    }
  });

  it("an approved CSV becomes unit rows with the source, retrieval date, manifest entry and attribution", async () => {
    const f = files(CSV.replace('"1,0"', '"10"'), mapping());
    const root = tempRoot([approval({ sha256: f.sha256 })]);
    const r = await runPanchayatPipeline({ mappingPath: f.mappingPath, inputPath: f.inputPath, root });
    const out = join(root, "data/reference/panchayat/units-TG.json");
    expect(r).toMatchObject({ written: out, rows: 3, approval: "t1", catalogued: true });
    const file = json(out) as PanchayatFile;
    expect(validatePanchayatFile(file, "TG")).toEqual([]);
    expect(file.fixture).toBeUndefined();
    expect(file.source).toMatchObject({ publisher: "SAMPLE publisher (test)", licenceKey: "test-licence", retrieved: "2026-01-03", url: `urn:sha256:${f.sha256}` });
    const [a, b, c] = file.elections[0].units!;
    expect(a).toEqual({ name: "Alpha", district: "Adilabad", mandal: "Tamsi", lgdCode: "195677", posts: 8, unopposed: true, reservation: { category: "SC", women: true }, winner: { name: "SAMPLE A" } });
    expect(b).toMatchObject({ name: "Beta, North", posts: 10, unopposed: false, turnoutPct: 81.5, winner: { name: "SAMPLE B", partyBacked: "Sample Party" }, reservation: { category: "GEN", women: false } });
    expect(c).toEqual({ name: "Gamma", district: "Adilabad", mandal: "Jainath", posts: 6 }); // empty cells are "not stated", never defaulted
    const gen = join(root, "data/generated");
    const entry = json(join(gen, "manifest.json")).datasets.find((d: { id: string }) => d.id === "panchayat-units-tg");
    expect(entry).toMatchObject({ rows: 3, asOf: "2026-01-03", licences: ["test-licence", "project-derived"], demo: false });
    expect(verifyManifest(gen, root)).toEqual([]);
    expect(readFileSync(join(root, "docs/ATTRIBUTION.md"), "utf8")).toContain("panchayat-units-tg");
  });

  it("a second approved election is merged and each election keeps its own source", async () => {
    const first = files(CSV.replace('"1,0"', "10"), mapping());
    const second = files("Panchayat,District,Seats\nAlpha,Adilabad,8\n", mapping({ election: { id: "tg-gp-older", level: "gp", year: 2019, period: "2019" }, columns: { name: "Panchayat", district: "District", posts: "Seats" }, values: undefined }));
    const root = tempRoot([approval({ sha256: first.sha256 }), approval({ id: "t2", sha256: second.sha256, publisher: "SAMPLE other publisher", url: "https://example.invalid/older.csv" })]);
    await runPanchayatPipeline({ ...first, root });
    await runPanchayatPipeline({ ...second, root });
    const file = json(join(root, "data/reference/panchayat/units-TG.json")) as PanchayatFile;
    expect(file.elections.map((e) => [e.id, e.unitSource!.publisher])).toEqual([["tg-gp-older", "SAMPLE other publisher"], ["tg-gp-test", "SAMPLE publisher (test)"]]);
    expect(file.otherSources!.map((s) => s.publisher)).toEqual(["SAMPLE publisher (test)"]);
    expect(verifyManifest(join(root, "data/generated"), root)).toEqual([]);
  });

  it("reads XLSX (chosen sheet and header row) and JSON (rows path), and a dry run writes nothing", async () => {
    const x = files(miniXlsx([["A title row"], ["Panchayat", "District", "Seats"], ["Alpha", "Adilabad", "8"], ["Beta & Co", "Adilabad", "6"]]),
      mapping({ format: "xlsx", sheet: "Results", headerRow: 2, columns: { name: "Panchayat", district: "District", posts: "Seats" }, values: undefined }), "input.xlsx");
    const j = files(JSON.stringify({ data: { rows: [{ gp: "Alpha", seats: 8 }] } }),
      mapping({ format: "json", rowsPath: "data.rows", columns: { name: "gp", posts: "seats" }, constants: { district: "Adilabad" }, values: undefined }), "input.json");
    const root = tempRoot([approval({ sha256: x.sha256 }), approval({ id: "t2", sha256: j.sha256 })]);
    const rx = await runPanchayatPipeline({ ...x, root, dryRun: true });
    expect(rx.file.elections[0].units!.map((u) => [u.name, u.posts])).toEqual([["Alpha", 8], ["Beta & Co", 6]]);
    const rj = await runPanchayatPipeline({ ...j, root, dryRun: true });
    expect(rj.file.elections[0].units).toEqual([{ name: "Alpha", district: "Adilabad", posts: 8 }]);
    expect(rx.written).toBeNull();
    expect(existsSync(join(root, "data/reference/panchayat/units-TG.json"))).toBe(false);
  });
});

describe("@E2E-381 panchayat pipeline refusals", () => {
  const run = async (input: string, m: PanchayatMapping, over: Partial<Approval> = {}, name = "input.csv") => {
    const f = files(input, m, name);
    const root = tempRoot([approval({ sha256: f.sha256, ...over })]);
    const p = runPanchayatPipeline({ mappingPath: f.mappingPath, inputPath: f.inputPath, root });
    return { p, root };
  };
  const good = CSV.replace('"1,0"', "10");
  const nothingWritten = (root: string) => expect(existsSync(join(root, "data/reference/panchayat/units-TG.json"))).toBe(false);

  it("refuses a file that is not approved, or approved for the other state, or changed by one byte", async () => {
    const f = files(good, mapping());
    for (const list of [[], [approval({ sha256: f.sha256, state: "AP" })], [approval({ sha256: sha256Hex(Buffer.from(good + " ")) })]]) {
      const root = tempRoot(list);
      await expect(runPanchayatPipeline({ ...f, root })).rejects.toThrow(/is not approved for TG/);
      nothingWritten(root);
    }
  });

  it("refuses the whole file when any column or key could be voter-level or personal", async () => {
    const withColumn = good.replace("Women\r\n", "Women,Voter name\r\n");
    const a = await run(withColumn, mapping());
    await expect(a.p).rejects.toThrow(/Voter name.*voter-level or personal/);
    nothingWritten(a.root);
    const b = await run(JSON.stringify([{ gp: "Alpha", extra: { epicNo: "x" } }]), mapping({ format: "json", columns: { name: "gp" }, constants: { district: "Adilabad", posts: 8 }, values: undefined }), {}, "input.json");
    await expect(b.p).rejects.toThrow(/epicNo: voter-level/);
    expect(validateMapping(mapping({ columns: { ...mapping().columns, winnerName: "Mobile number" } })).join()).toMatch(/voter-level or personal/);
  });

  it("refuses unexplained values, missing columns, a party column for gram panchayats and an unregistered licence", async () => {
    await expect((await run(good.replace(",SC,Yes", ",ST,Yes"), mapping())).p).rejects.toThrow(/reservationCategory value 'ST' is not listed/);
    await expect((await run(good.replace(",8,Y,", ",eight,Y,"), mapping())).p).rejects.toThrow(/posts 'eight' is not a number/);
    await expect((await run(good.replace("Mandal,Code", "Block,Code"), mapping())).p).rejects.toThrow(/no column 'Mandal'/);
    await expect((await run(good, mapping({ columns: { ...mapping().columns, party: "Backed by" } }))).p).rejects.toThrow(/non-party/);
    const l = await run(good, mapping(), { licenceKey: "not-registered" });
    await expect(l.p).rejects.toThrow(/not in data\/reference\/licences.json/);
    nothingWritten(l.root);
    expect(validateApproval({ ...approval(), sha256: undefined, url: undefined }).join()).toMatch(/needs the approved url or the file's sha256/);
    expect(validateApproval({ ...approval({ sha256: "ABC" }), approvedBy: "" }).join()).toMatch(/approvedBy is required.*64 lower-case hex/);
  });

  it("a sample approval can never write under data/, and only the committed list authorises a write there", async () => {
    const shipped = join(REPO, "data/reference/panchayat/units-TG.json");
    const before = readFileSync(shipped, "utf8");
    const s = await run(good, mapping(), { fixture: true });
    await expect(s.p).rejects.toThrow(/sample approval cannot write under data/);
    const f = files(good, mapping());
    const root = tempRoot([approval({ sha256: f.sha256, fixture: true })]);
    const outDir = join(tmp(), "out");
    const r = await runPanchayatPipeline({ ...f, root, outDir });
    expect(r.catalogued).toBe(false);
    expect(json(join(outDir, "units-TG.json")).fixture).toBe(true);
    expect(existsSync(join(root, "data/generated/manifest.json"))).toBe(false);
    await expect(runPanchayatPipeline({ ...f, root, outDir: join(REPO, "data/reference/panchayat") })).rejects.toThrow(/sample approval cannot write under data/);
    const other = join(tmp(), "approvals.json");
    put(other, { schema: 1, approvals: [approval({ sha256: f.sha256 })] });
    await expect(runPanchayatPipeline({ ...f, root, approvalsPath: other })).rejects.toThrow(/committed approvals list/);
    expect(readFileSync(shipped, "utf8")).toBe(before);
  });

  it("the command refuses an unapproved file with a non-zero exit", () => {
    const f = files(good, mapping());
    const r = spawnSync(process.execPath, [join(REPO, "node_modules/tsx/dist/cli.mjs"), join(REPO, "scripts/panchayat-import.ts"), "--mapping", f.mappingPath, "--input", f.inputPath], { cwd: REPO, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refused: this file \(sha256 [0-9a-f]{64}\) is not approved/);
  });
});

describe("@E2E-382 panchayat pipeline fetching (local stub server only)", () => {
  let server: Server, base = "";
  const hits: { path: string; agent: string }[] = [];
  const body = "Panchayat,District,Seats\nAlpha,Adilabad,8\n";
  const site: { robots: { status: number; text: string } } = { robots: { status: 200, text: "" } };
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push({ path: req.url!, agent: String(req.headers["user-agent"]) });
      if (req.url === "/robots.txt") { res.writeHead(site.robots.status); return res.end(site.robots.text); }
      if (req.url === "/moved.csv") { res.writeHead(302, { location: "/open/results.csv" }); return res.end(); }
      if (req.url === "/open/results.csv" || req.url === "/closed/results.csv") { res.writeHead(200); return res.end(body); }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => { server.close(() => r()); }));
  beforeEach(() => { hits.length = 0; site.robots = { status: 200, text: "User-agent: *\nDisallow: /closed/\n" }; });
  const quick = { sleep: async () => {} };
  const m = mapping({ columns: { name: "Panchayat", district: "District", posts: "Seats" }, values: undefined });

  it("fetches an approved URL with two requests and a generic User-Agent, and records the retrieval date", async () => {
    const url = `${base}/open/results.csv`;
    const f = files(body, m);
    const root = tempRoot([approval({ url, retrieved: undefined })]);
    const waits: number[] = [];
    const r = await runPanchayatPipeline({ mappingPath: f.mappingPath, url, root, today: "2026-02-03", fetch: { sleep: async (ms) => { waits.push(ms); } } });
    expect(r.file.source).toMatchObject({ url, retrieved: "2026-02-03" });
    expect(hits.map((h) => h.path)).toEqual(["/robots.txt", "/open/results.csv"]);
    expect(new Set(hits.map((h) => h.agent))).toEqual(new Set([USER_AGENT]));
    expect(USER_AGENT).not.toMatch(/@|mailto/);
    expect(waits).toEqual([2000]);
  });

  it("sends nothing for a URL that is not approved", async () => {
    const f = files(body, m);
    const root = tempRoot([approval({ url: `${base}/open/results.csv` })]);
    await expect(runPanchayatPipeline({ mappingPath: f.mappingPath, url: `${base}/open/results.csv?x=1`, root, fetch: quick })).rejects.toThrow(/nothing was fetched/);
    expect(hits).toEqual([]);
  });

  it("honours robots.txt and never requests a refused file", async () => {
    const url = `${base}/closed/results.csv`;
    const f = files(body, m);
    const root = tempRoot([approval({ url })]);
    await expect(runPanchayatPipeline({ mappingPath: f.mappingPath, url, root, fetch: quick })).rejects.toThrow(/robots.txt .* does not allow/);
    expect(hits.map((h) => h.path)).toEqual(["/robots.txt"]);
    site.robots = { status: 503, text: "" };
    await expect(fetchApproved(`${base}/open/results.csv`, quick)).rejects.toThrow(/answered 503; not fetching without it/);
    site.robots = { status: 200, text: "User-agent: *\nCrawl-delay: 600\n" };
    await expect(fetchApproved(`${base}/open/results.csv`, quick)).rejects.toThrow(/crawl delay of 600/);
    expect(hits.some((h) => h.path === "/open/results.csv")).toBe(false);
    site.robots = { status: 404, text: "" };
    expect((await fetchApproved(`${base}/open/results.csv`, quick)).toString()).toBe(body);
  });

  it("refuses redirects, oversize files, a changed file, plain http elsewhere and URLs with credentials", async () => {
    await expect(fetchApproved(`${base}/moved.csv`, quick)).rejects.toThrow(/redirects are not followed/);
    await expect(fetchApproved(`${base}/open/results.csv`, { ...quick, maxBytes: 5 })).rejects.toThrow(/larger than 5 bytes/);
    const url = `${base}/open/results.csv`;
    const f = files(body, m);
    const root = tempRoot([approval({ url, sha256: sha256Hex(Buffer.from("something else")) })]);
    await expect(runPanchayatPipeline({ mappingPath: f.mappingPath, url, root, fetch: quick })).rejects.toThrow(/sha256 differs/);
    const never = (async () => { throw new Error("no network in this test"); }) as unknown as typeof fetch;
    await expect(fetchApproved("http://example.invalid/a.csv", { fetchImpl: never })).rejects.toThrow(/only https/);
    await expect(fetchApproved("https://u:p@example.invalid/a.csv", { fetchImpl: never })).rejects.toThrow(/credentials/);
  });

  it("reads robots rules: our own group wins over the wildcard, longest rule decides, fragments of our name do not match", () => {
    const text = "User-agent: *\nDisallow: /\n\nUser-agent: PeoplePulse-data\nDisallow: /private\nAllow: /private/open$\n";
    expect(robotsVerdict(text, "/results.csv").allowed).toBe(true);
    expect(robotsVerdict(text, "/private/x").allowed).toBe(false);
    expect(robotsVerdict(text, "/private/open").allowed).toBe(true);
    expect(robotsVerdict("User-agent: data\nAllow: /\n\nUser-agent: *\nDisallow: /*.csv$\n", "/results.csv").allowed).toBe(false);
  });
});
