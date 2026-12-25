/** S-213: a source mandal spelling is paired with a directory mandal only on the evidence of shared village names. */
import { describe, expect, test } from "vitest";
import type { PanchayatUnit } from "../../src/lib/panchayat";
import { buildCrosswalk } from "../../src/lib/panchayatCrosswalk";
import { buildDirectory, joinUnits, type LgdFile } from "../../src/lib/panchayatUnits";

const NAMES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
const lgd: LgdFile = {
  districts: [["1", "Kumuram Bheem Asifabad"]],
  mandals: [["10", "Gundlapally", "1"], ["20", "Tanoor", "1"]],
  gps: NAMES.map((n, i) => [String(100 + i), n, "", "10"]),
  villages: [["900", "Alpha", "", "20"]],
};
const unit = (name: string, mandal = "Gundlapalle", district = "Komaram Bheem"): PanchayatUnit => ({ name, district, mandal, posts: 1 });

describe("panchayat mandal pairing", () => {
  test("pairs a differently spelled mandal and district, and the rows then match by name", () => {
    const units = NAMES.map((n) => unit(n));
    const pairs = buildCrosswalk(lgd, [units]);
    expect(pairs).toEqual([{ district: "Komaram Bheem", mandal: "Gundlapalle", lgdDistrict: "Kumuram Bheem Asifabad", lgdMandal: "Gundlapally", shared: 6, of: 6, nextBest: 1 }]);
    expect(joinUnits(units, "gp", buildDirectory(lgd)).stats.byName).toBe(0);
    const joined = joinUnits(units, "gp", buildDirectory(lgd, pairs));
    expect(joined.stats.byName).toBe(6);
    expect(joined.units[0]).toMatchObject({ district: "Komaram Bheem", lgdDistrict: "Kumuram Bheem Asifabad", lgdMandal: "Gundlapally" });
  });
  test("leaves out a mandal with too few shared names, however alike the spelling", () => {
    expect(buildCrosswalk(lgd, [[unit("Alpha"), unit("Bravo"), unit("Charlie"), unit("Delta")]])).toEqual([]);
    expect(buildCrosswalk(lgd, [[...NAMES.map((n) => unit(n)), ...NAMES.concat("x").map((n) => unit(`${n} other`))]])).toEqual([]);
  });
  test("drops a pair that would give one directory mandal to two source mandals in one election", () => {
    const both = [...NAMES.map((n) => unit(n)), ...NAMES.map((n) => unit(n, "Gundla Palli Kotta"))];
    expect(buildCrosswalk(lgd, [both])).toEqual([]);
  });
});

describe("spelling variants inside one mandal", () => {
  const dirOf = (...names: string[]) => buildDirectory({ districts: [["1", "D"]], mandals: [["10", "M", "1"]], gps: names.map((n, i) => [String(100 + i), n, "", "10"]) });
  const row = (name: string) => unit(name, "M", "D");
  test("matches the same name written another way, and counts it", () => {
    const r = joinUnits([row("Burnur"), row("10)Ashodha")], "gp", dirOf("Burnoor", "Asodha"));
    expect(r.stats).toMatchObject({ byName: 2, byNameSpelling: 2, unmatched: 0 });
    expect(r.units.map((u) => u.matchedLgd)).toEqual(["100", "101"]);
  });
  test("leaves a different vowel or letter unmatched", () => {
    expect(joinUnits([row("Pochera"), row("Kachikanti")], "gp", dirOf("Pochara", "Kachkanti")).stats).toMatchObject({ byName: 0, unmatched: 2 });
  });
  test("does not choose between two candidates, or take a panchayat an exact row holds", () => {
    expect(joinUnits([row("Ramapur")], "gp", dirOf("Raamapur", "Ramapoor", "Ramaapur")).stats.byName).toBe(0);
    expect(joinUnits([row("Venkatapoor"), row("Venkatapooru"), row("Venkataapur")], "gp", dirOf("Venkatapur")).stats.byName).toBe(0);
    const r = joinUnits([row("Donur"), row("Donoor")], "gp", dirOf("Donur"));
    expect(r.stats).toMatchObject({ byName: 1, byNameSpelling: 0, conflicts: 0, unmatched: 1 });
    expect(r.units[0].matchedLgd).toBe("100");
  });
});
