import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { placeParishadUnits, placeUndividedUnits, REASONS } from "../../src/lib/panchayatUndivided";
import type { CrosswalkPairs, ParishadUnit, UndividedLgd, UndividedUnit } from "../../src/lib/panchayatUndivided";
import { ANALYTICS_TEXT } from "../../src/components/analytics/analyticsText";

const rd = (p: string) => JSON.parse(readFileSync(resolve(__dirname, "../..", p), "utf8"));
const lgd = { AP: rd("data/generated/geo/lgd-AP.json") as UndividedLgd, TG: rd("data/generated/geo/lgd-TG.json") as UndividedLgd };
const pairs = rd("data/generated/geo/district-crosswalk.json").pairs as CrosswalkPairs;
const sample = rd("e2e/fixtures/panchayat/undivided-2013-SAMPLE.json") as { label: string; fixture: boolean; units: (UndividedUnit & { note: string })[] };
const table = () => placeUndividedUnits(sample.units, lgd, pairs);
const of = (name: string, mandal: string | undefined, district: string) => table().placements.find((p) => p.unit.name === name && p.unit.mandal === mandal && p.unit.district === district)!;

describe("@E2E-576 the undivided-state table is derived only from repository data", () => {
  it("the sample is labelled, and every placement names the directory fact it rests on", () => {
    expect(sample.fixture).toBe(true);
    expect(sample.label).toMatch(/^SAMPLE/);
    const t = table();
    expect(t.placements.some((p) => p.state === "TG")).toBe(true);
    expect(t.placements.some((p) => p.state === "AP")).toBe(true);
    expect(of("Bandal Nagpur", "Tamsi", "Adilabad")).toMatchObject({ state: "TG", basis: "lgd-code" });
    expect(of("Kunavaram", "Kunavaram", "Khammam")).toMatchObject({ state: "AP", basis: "lgd-code" });
    expect(of("Sample Village B", "Kunavaram", "Khammam")).toMatchObject({ state: "AP", basis: "lgd-mandal" });
    expect(of("Sample Village A", "Tamsi", "Adilabad")).toMatchObject({ state: "TG", basis: "lgd-mandal" });
    expect(of("Sample Village C", "Atmakur", "Nellore")).toMatchObject({ state: "AP", basis: "lgd-mandal+district" });
    expect(of("Sample Village D", "Atmakur", "Mahbubnagar")).toMatchObject({ state: "TG", basis: "lgd-mandal+district" });
  });
  it("the same input gives the same table, and an empty directory places nothing", () => {
    expect(table()).toEqual(table());
    const none = placeUndividedUnits(sample.units, { AP: { districts: [], mandals: [], gps: [] }, TG: { districts: [], mandals: [], gps: [] } }, { AP: [], TG: [] });
    expect(none.counts.AP + none.counts.TG).toBe(0);
    expect(none.counts.unresolved).toBe(sample.units.length);
  });
});

describe("@E2E-577 unresolved units are listed and counted", () => {
  it("each unresolved unit carries a reason and the counts add up", () => {
    const t = table();
    const open = t.placements.filter((p) => p.state === null);
    expect(open.length).toBe(t.counts.unresolved);
    expect(open.length).toBeGreaterThanOrEqual(5);
    expect(open.every((p) => p.reason && REASONS.includes(p.reason) && p.basis === null && p.evidence === null)).toBe(true);
    expect(t.counts.AP + t.counts.TG + t.counts.unresolved).toBe(t.counts.total);
    expect(Object.values(t.counts.byReason).reduce((a, b) => a + b, 0)).toBe(t.counts.unresolved);
    expect(of("Sample Village E", "Atmakur", "Nalgonda").reason).toBe("mandal_in_both_states_district_unclear");
    expect(of("Sample Village F", "Gudur", "Unknown District").reason).toBe("mandal_in_both_states_district_unclear");
    expect(of("Sample Village G", "Sample Unlisted Mandal", "Adilabad").reason).toBe("mandal_not_in_directory");
    expect(of("Sample Village H", undefined, "Adilabad").reason).toBe("no_mandal_given");
    expect(of("Wrong Name", "Tamsi", "Adilabad").reason).toBe("code_name_mismatch");
    expect(of("Bandal Nagpur", "Kunavaram", "Adilabad").reason).toBe("code_and_mandal_disagree");
  });
});

describe("@E2E-578 the comparability note is present in both languages", () => {
  it("English and Telugu text exist for the note, the headings and every reason", () => {
    const keys = ["an2.pn.und.title", "an2.pn.und.note", "an2.pn.und.unresolved", ...REASONS.map((r) => `an2.pn.und.reason.${r}`)];
    for (const k of keys) {
      expect((ANALYTICS_TEXT.en as Record<string, string>)[k], k).toBeTruthy();
      expect((ANALYTICS_TEXT.te as Record<string, string>)[k], k).toMatch(/[\u0C00-\u0C7F]/);
    }
    expect(ANALYTICS_TEXT.en["an2.pn.und.note" as keyof typeof ANALYTICS_TEXT.en]).toMatch(/not (the same|like for like)/i);
  });
});

describe("@E2E-579 no unit is placed without a derivation", () => {
  it("a placed unit always has a state, a basis and evidence; an unplaced one has none of them", () => {
    for (const p of table().placements) {
      if (p.state) { expect(p.basis).toBeTruthy(); expect(p.evidence).toBeTruthy(); expect(p.reason).toBeNull(); }
      else { expect(p.basis).toBeNull(); expect(p.evidence).toBeNull(); expect(p.reason).toBeTruthy(); }
    }
  });
  it("a district alone never places a unit", () => {
    const p = placeUndividedUnits([{ name: "X", district: "Adilabad" }, { name: "Y", district: "Nellore", mandal: "" }], lgd, pairs);
    expect(p.counts.AP + p.counts.TG).toBe(0);
  });
  it("a code the directory does not hold falls back to the mandal, not to a guess", () => {
    const p = placeUndividedUnits([{ name: "Z", district: "Adilabad", mandal: "Tamsi", lgdCode: "0" }], lgd, pairs).placements[0];
    expect(p).toMatchObject({ state: "TG", basis: "lgd-mandal" });
  });
});

// ---- S-211: the same table for the 2014 MPTC and ZPTC round ----
const parishad = rd("e2e/fixtures/panchayat/parishad-2014-SAMPLE.json") as { label: string; fixture: boolean; units: (ParishadUnit & { note: string })[] };
const t14 = () => placeParishadUnits(parishad.units, lgd, pairs);

describe("@E2E-580 the 2014 MPTC and ZPTC round reuses the undivided-state table", () => {
  it("is a labelled sample, and places units by mandal with the same derivations as 2013", () => {
    expect(parishad.fixture).toBe(true);
    expect(parishad.label).toMatch(/^SAMPLE/);
    expect(parishad.units.map((u) => u.level).sort()).toEqual(["mptc", "mptc", "mptc", "mptc", "zptc", "zptc", "zptc"]);
    const t = t14();
    const at = (i: number) => t.placements[i];
    expect(at(0)).toMatchObject({ state: "TG", basis: "lgd-mandal" }); // the gram panchayat code on an MPTC is not used
    expect(at(1)).toMatchObject({ state: "TG", basis: "lgd-mandal" });
    expect(at(2)).toMatchObject({ state: "AP", basis: "lgd-mandal" });
    expect(at(3)).toMatchObject({ state: "AP", basis: "lgd-mandal+district" });
    expect(t.counts).toMatchObject({ total: 7, AP: 2, TG: 2, unresolved: 3 });
  });
  it("never places by a gram panchayat code: a code that would disagree with the mandal changes nothing", () => {
    const u: ParishadUnit = { level: "mptc", name: "Bandal Nagpur", district: "Adilabad", mandal: "Kunavaram", lgdCode: "195677" };
    const p = placeParishadUnits([u], lgd, pairs).placements[0];
    expect(p).toMatchObject({ state: "AP", basis: "lgd-mandal" });
    expect(placeUndividedUnits([u], lgd, pairs).placements[0].state).toBeNull(); // the gram panchayat rule would have refused it
  });
});

describe("@E2E-581 the 2014 round lists unresolved units and carries its comparability note in both languages", () => {
  it("lists and counts the unresolved units with their reasons", () => {
    const t = t14();
    expect(t.counts.unresolved).toBe(3);
    expect(t.placements.filter((p) => !p.state).map((p) => p.reason).sort()).toEqual(["mandal_in_both_states_district_unclear", "mandal_not_in_directory", "no_mandal_given"]);
    expect(t.counts.AP + t.counts.TG + t.counts.unresolved).toBe(t.counts.total);
    expect(t.placements.every((p) => (p.state ? !!p.basis && !!p.evidence : !!p.reason))).toBe(true);
  });
  it("has the note and the heading in English and Telugu", () => {
    for (const k of ["an2.pn.und14.title", "an2.pn.und14.note"]) {
      expect((ANALYTICS_TEXT.en as Record<string, string>)[k], k).toBeTruthy();
      expect((ANALYTICS_TEXT.te as Record<string, string>)[k], k).toMatch(/[\u0C00-\u0C7F]/);
    }
    expect((ANALYTICS_TEXT.en as Record<string, string>)["an2.pn.und14.note"]).toMatch(/not the same area/);
  });
});
