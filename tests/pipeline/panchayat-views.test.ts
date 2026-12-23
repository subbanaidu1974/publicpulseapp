/**
 * S-213 to S-217: reservation trends, stated-party counts, constituency lists, the match report, paging and the shareable view address.
 * Unit rows here are invented samples; only place names and codes come from the Local Government Directory.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validatePanchayatFile } from "../../src/lib/panchayat";
import type { PanchayatElection, PanchayatFile, PanchayatSource, PanchayatUnit } from "../../src/lib/panchayat";
import { seatPanchayats } from "../../src/lib/panchayatSeats";
import type { SeatUnits } from "../../src/lib/panchayatSeats";
import { buildDirectory, joinUnits, partyTally, reservationRows, trends, womenCount } from "../../src/lib/panchayatUnits";
import type { LgdFile } from "../../src/lib/panchayatUnits";
import { BROWSE_BASE, browseHash, parseBrowseHash } from "../../src/lib/panchayatUrl";
import { matchReport } from "../../pipeline/panchayat/report";
import { UNIT_PAGE, createAnalyticsRouter } from "../../server/analytics-api";
import type { Datasets } from "../../server/api";
import { isAnalyticsHash } from "../../src/components/analytics/AnalyticsRoot";

const REPO = resolve(__dirname, "../..");
const rd = (p: string) => JSON.parse(readFileSync(resolve(REPO, p), "utf8"));
const lgd: LgdFile = rd("data/generated/geo/lgd-TG.json");
const seats: SeatUnits = rd("data/generated/geo/ac-units.json").units.TG;
const fixture = (): PanchayatFile => rd("e2e/fixtures/panchayat/units-TG.json");
const SRC: PanchayatSource = { publisher: "SAMPLE (test)", url: "https://example.invalid/a", licence: "none", terms: "invented", retrieved: "2026-01-01", quality: "secondary" };
const unit = (name: string, over: Partial<PanchayatUnit> = {}): PanchayatUnit => ({ name, district: "Adilabad", mandal: "Tamsi", posts: 8, ...over });
const election = (id: string, year: number, units: PanchayatUnit[], over: Partial<PanchayatElection> = {}): PanchayatElection => ({ id, level: "gp", year, period: String(year), units, ...over });

describe("@E2E-383 reservation as stated, cycle by cycle, with each cycle's source and changes", () => {
  const units = [
    unit("A", { reservation: { category: "SC", women: true }, unopposed: true }),
    unit("B", { reservation: { category: "SC", women: false }, turnoutPct: 80 }),
    unit("C", { reservation: { category: "GEN" }, turnoutPct: 70 }),
    unit("D", { reservation: { women: true } }),
    unit("E"),
  ];

  it("counts by category in a fixed order, keeps unstated apart and never assumes unreserved", () => {
    expect(reservationRows(units).map((r) => [r.category, r.units, r.unopposed, r.meanTurnoutPct])).toEqual([["SC", 2, 1, 80], ["GEN", 1, null, 70], ["none", 2, null, null]]);
    expect(womenCount(units)).toEqual({ reserved: 2, notReserved: 1, notStated: 2 });
  });

  it("each cycle carries its own source and what differs from the cycle before", () => {
    const other = { ...SRC, publisher: "SAMPLE other", url: "https://example.invalid/b" };
    const t = trends([
      election("a", 2019, units),
      election("b", 2025, [unit("A", { reservation: { category: "ST", women: true } }), unit("B", { reservation: { category: "SC", women: false } }), unit("F")], { unitSource: other, scope: "one district", caveats: ["note"] }),
    ], "gp", SRC);
    expect(t.points.map((p) => p.source!.publisher)).toEqual(["SAMPLE (test)", "SAMPLE other"]);
    expect(t.points[0].changes).toEqual([]);
    expect(t.points[1].changes).toEqual([{ code: "units_new", n: 1 }, { code: "units_gone", n: 3 }, { code: "reservation_differs", n: 1 }, { code: "source_differs" }, { code: "scope_differs" }]);
    expect(t.points[1].caveats).toEqual(["note"]);
    expect(t.notes.join(" ")).toMatch(/only where the source states it/);
    expect(trends([election("a", 2019, [unit("A")]), election("b", 2025, [unit("A")])], "gp").points[1]).toMatchObject({ changes: [], source: null });
  });

  it("the format refuses an empty or unknown reservation and the sample states some units and leaves others unstated", () => {
    const f = (r: unknown) => validatePanchayatFile({ state: "TG", source: SRC, elections: [election("a", 2025, [unit("A", { reservation: r as never })])] }, "TG").join();
    expect(f({})).toMatch(/needs a category or a women flag/);
    expect(f({ category: "OC" })).toMatch(/category must be one of/);
    expect(f({ women: "yes" })).toMatch(/women must be true or false/);
    expect(f({ category: "BC" })).toBe("");
    const rows = fixture().elections.flatMap((e) => e.units!);
    expect(rows.some((u) => u.reservation) && rows.some((u) => !u.reservation)).toBe(true);
  });
});

describe("@E2E-384 stated party counts", () => {
  const units = [
    unit("A", { winner: { name: "SAMPLE 1", partyBacked: "Zeta" } }), unit("B", { winner: { name: "SAMPLE 2", partyBacked: "Alpha" } }),
    unit("C", { winner: { name: "SAMPLE 3", partyBacked: "Zeta" } }), unit("D", { winner: { name: "SAMPLE 4" } }), unit("E"),
  ];
  it("gram panchayats count only stated backing, listed by party name, and say how many state nothing", () => {
    expect(partyTally(units, "gp")).toEqual({ basis: "backed", rows: [{ party: "Alpha", units: 1 }, { party: "Zeta", units: 2 }], notStated: 2, units: 5 });
  });
  it("MPTC and ZPTC count the published party and never fall back to a backing claim", () => {
    const m = [unit("A", { winner: { name: "S", party: "Beta" } }), unit("B", { winner: { name: "S", partyBacked: "Alpha" } })];
    expect(partyTally(m, "mptc")).toEqual({ basis: "party", rows: [{ party: "Beta", units: 1 }], notStated: 1, units: 2 });
    expect(validatePanchayatFile({ state: "TG", source: SRC, elections: [election("m", 2025, m, { level: "mptc" })] }, "TG")).toEqual([]);
    expect(validatePanchayatFile({ state: "TG", source: SRC, elections: [election("g", 2025, m)] }, "TG").join()).toMatch(/non-party/);
  });
});

describe("@E2E-385 mandals and panchayats of a constituency", () => {
  const dir = buildDirectory(lgd);
  const owners = new Map<string, number[]>();
  for (const [no, s] of Object.entries(seats)) for (const m of s.mandals ?? []) owners.set(String(m), [...(owners.get(String(m)) ?? []), Number(no)]);

  it("a mandal listed under two seats appears under both, whole and marked", () => {
    const [code, nos] = [...owners.entries()].find(([c, n]) => n.length > 1 && lgd.gps.some((g) => String(g[3]) === c))!;
    const lists = nos.map((no) => seatPanchayats(lgd, seats, no, null)!.mandals.find((m) => m.code === code)!);
    expect(lists[0].sharedWith).toContain(nos[1]);
    expect(lists[1].sharedWith).toContain(nos[0]);
    expect(lists[0].panchayats).toEqual(lists[1].panchayats);
    expect(lists[0].panchayats.length).toBeGreaterThan(0);
  });

  it("a result appears only for a panchayat a loaded row was matched to; the rest are not loaded", () => {
    const latest = fixture().elections.find((e) => e.id === "fx-gp-2025")!;
    const joined = joinUnits(latest.units!, "gp", dir, latest.id).units;
    const seat = Number(Object.keys(seats).find((no) => seatPanchayats(lgd, seats, Number(no), joined)!.mandals.some((m) => m.name === "Tamsi")));
    const list = seatPanchayats(lgd, seats, seat, joined)!;
    const gps = list.mandals.flatMap((m) => m.panchayats);
    const loaded = gps.filter((g) => g.result);
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.length).toBeLessThan(gps.length);
    expect(loaded.every((g) => /^SAMPLE WINNER/.test(g.result!.winner!))).toBe(true);
    expect(seatPanchayats(lgd, seats, seat, null)!.mandals.flatMap((m) => m.panchayats).every((g) => g.result === null)).toBe(true);
    expect(list.withoutMandal).toBe(lgd.gps.filter((g) => !g[3]).length);
    expect(seatPanchayats(lgd, seats, 9999, null)).toBeNull();
  });
});

describe("@E2E-386 place matching report", () => {
  // The directory now gives every panchayat a mandal, so the case without one is made here by blanking one.
  const orphan = [...lgd.gps[0].slice(0, 3), ""];
  const withOrphan = { ...lgd, gps: [orphan, ...lgd.gps.slice(1)] };
  const dir = buildDirectory(withOrphan);
  const code = String(orphan[0]), name = String(orphan[1]);

  it("a panchayat the directory lists without a mandal matches by code when the name agrees, and never by name alone", () => {
    expect(joinUnits([unit(name, { lgdCode: code })], "gp", dir).units[0]).toMatchObject({ match: "code", matchedLgd: code, lgdDistrict: null, lgdMandal: null });
    expect(joinUnits([unit(name, { lgdCode: code })], "gp", dir).stats).toMatchObject({ byCode: 1, codeNoMandal: 1 });
    expect(joinUnits([unit("Some Other Name", { lgdCode: code })], "gp", dir).units[0]).toMatchObject({ match: "conflict", matchedLgd: null });
    expect(joinUnits([unit(name, { district: "", mandal: undefined })], "gp", dir).units[0].match).toBe("none");
  });

  it("two rows claiming one panchayat are both reported as conflicts", () => {
    const r = joinUnits([unit(name, { lgdCode: code }), unit(name, { lgdCode: code })], "gp", dir);
    expect(r.units.map((u) => u.match)).toEqual(["conflict", "conflict"]);
    expect(r.stats).toMatchObject({ byCode: 0, codeNoMandal: 0, conflicts: 2 });
    const report = matchReport({ state: "TG", source: SRC, elections: [election("a", 2025, [unit(name, { lgdCode: code }), unit(name, { lgdCode: code }), unit("X", { lgdCode: code })])] }, "TG", withOrphan);
    expect(report.elections[0].conflicts.map((c) => c.reason)).toEqual([expect.stringMatching(/another row/), expect.stringMatching(/another row/), expect.stringMatching(/the name differs/)]);
  });

  it("gives the rate, every unmatched unit and every conflict, and refuses an invalid file", () => {
    const r = matchReport(fixture(), "TG", lgd);
    expect(r.fixture).toBe(true);
    expect(r.elections.map((e) => [e.year, e.total, e.matched, e.ratePct, e.unmatched.length, e.conflicts.length])).toEqual([[2019, 12, 12, 100, 0, 0], [2025, 14, 12, 85.7, 1, 1]]);
    expect(r.elections[1].conflicts[0].reason).toMatch(/Kumuram Bheem Asifabad/);
    expect(() => matchReport({ state: "TG" }, "TG", lgd)).toThrow(/source needs/);
  });

  it("the command prints the report on the sample file and says it is a sample", () => {
    const r = spawnSync(process.execPath, [join(REPO, "node_modules/tsx/dist/cli.mjs"), join(REPO, "scripts/panchayat-match.ts")], { cwd: REPO, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/SAMPLE DATA/);
    expect(r.stdout).toMatch(/12 of 14 matched, 85\.7%/);
  });
});

describe("@E2E-387 paging beyond one page, and the constituency and trend endpoints", () => {
  let server: Server, base = "", dirPath = "";
  const before = process.env.PANCHAYAT_UNITS_DIR;
  const many = Array.from({ length: 450 }, (_, i) => unit(`Sample Place ${String(i).padStart(3, "0")}`, { winner: { name: "SAMPLE", ...(i % 3 === 0 ? { partyBacked: "Sample Party" } : {}) } }));
  beforeAll(async () => {
    dirPath = mkdtempSync(join(tmpdir(), "pp-pn-api-"));
    writeFileSync(join(dirPath, "units-TG.json"), JSON.stringify({ state: "TG", fixture: true, source: SRC, elections: [election("many", 2025, [...many].reverse(), { unitSource: { ...SRC, publisher: "SAMPLE of this election" } })] }));
    process.env.PANCHAYAT_UNITS_DIR = dirPath;
    const app = express();
    app.use("/api/v1", createAnalyticsRouter({ elections: [], demo: true } as unknown as Datasets, { baseDir: REPO }));
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/analytics/panchayat`;
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.PANCHAYAT_UNITS_DIR; else process.env.PANCHAYAT_UNITS_DIR = before;
    await new Promise<void>((r) => { server.close(() => r()); });
    rmSync(dirPath, { recursive: true, force: true });
  });
  const get = async (path: string) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };

  it("pages through every unit once, by name, with the whole-scope tally and the election's own source", async () => {
    const names: string[] = [];
    for (const p of [1, 2, 3]) {
      const { body } = await get(`/TG/units?district=Adilabad&mandal=Tamsi&page=${p}`);
      expect(body).toMatchObject({ page: p, pages: 3, pageSize: UNIT_PAGE, unitTotal: 450, tally: { basis: "backed", notStated: 300, units: 450 }, source: { publisher: "SAMPLE of this election" } });
      names.push(...body.units.map((u: { name: string }) => u.name));
    }
    expect(names).toEqual(many.map((u) => u.name));
    expect((await get("/TG/units?district=Adilabad&mandal=Tamsi&page=99")).body.page).toBe(3);
    expect((await get("/TG/units")).body).toMatchObject({ page: 1, pages: 1, units: [] });
    expect((await get("/TG/units?q=sample%20place%20449")).body.units).toHaveLength(1);
    for (const bad of ["0", "-1", "x", "1.5"]) expect((await get(`/TG/units?page=${bad}`)).status, bad).toBe(400);
  });

  it("the constituency list answers for a real seat, refuses bad numbers and says not loaded for a state without a file", async () => {
    const tg = await get("/TG/constituency/1");
    expect(tg.status).toBe(200);
    expect(tg.body).toMatchObject({ available: true, loaded: true, fixture: true, election: { id: "many" }, source: { publisher: "SAMPLE of this election" } });
    const ap = await get("/AP/constituency/1");
    expect(ap.body).toMatchObject({ available: true, loaded: false, election: null, source: null, fixture: false });
    expect(ap.body.mandals.length).toBeGreaterThan(0);
    expect((await get("/TG/constituency/999")).status).toBe(404);
    expect((await get("/TG/constituency/abc")).status).toBe(400);
    expect((await get("/XX/constituency/1")).status).toBe(404);
    expect((await get("/TG/trends")).body.trends[0].points[0].source.publisher).toBe("SAMPLE of this election");
  });
});

describe("@E2E-388 the shareable view address", () => {
  it("round-trips a view, names its state and leaves a plain address for the start view", () => {
    const v = { election: "fx-gp-2025", district: "Kumuram Bheem Asifabad", mandal: "Wankidi", q: "a&b=c", page: 3 };
    const h = browseHash(v, "TG");
    expect(h.startsWith(`${BROWSE_BASE}?`)).toBe(true);
    expect(parseBrowseHash(h, "TG")).toEqual(v);
    expect(browseHash({}, "TG")).toBe(BROWSE_BASE);
    expect(browseHash({ page: 1 }, "TG")).toBe(BROWSE_BASE);
  });
  it("ignores a view of another state, junk pages and other pages' addresses", () => {
    expect(parseBrowseHash(browseHash({ district: "Adilabad" }, "TG"), "AP")).toEqual({});
    expect(parseBrowseHash(`${BROWSE_BASE}?page=abc&q=`, "TG")).toEqual({});
    expect(parseBrowseHash("#/analytics/turnout?district=x", "TG")).toEqual({});
    expect(parseBrowseHash(`${BROWSE_BASE}?q=${"x".repeat(500)}`, "TG").q).toHaveLength(100);
  });
  it("only the panchayat page may carry a view", () => {
    expect(isAnalyticsHash(`${BROWSE_BASE}?district=Adilabad`)).toBe(true);
    expect(isAnalyticsHash(BROWSE_BASE)).toBe(true);
    expect(isAnalyticsHash("#/analytics/turnout/")).toBe(true);
    expect(isAnalyticsHash("#/analytics/turnout?x=1")).toBe(false);
    expect(isAnalyticsHash("#/analytics/panchayatx")).toBe(false);
  });
});
