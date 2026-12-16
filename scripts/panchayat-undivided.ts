/**
 * S-209: place the units of a 2013 (undivided-state) file in today's Andhra Pradesh or Telangana, from repository directory data only.
 *   npx tsx scripts/panchayat-undivided.ts --units <file.json> [--out <report.md>]
 * The units file is { "units": [{ name, district, mandal?, lgdCode? }] }. Prints the counts and every unresolved unit with its reason.
 * With --out, writes a Markdown table whose first heading carries the word of the input (a file named SAMPLE stays SAMPLE).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { placeUndividedUnits } from "../src/lib/panchayatUndivided";
import type { CrosswalkPairs, UndividedLgd, UndividedUnit } from "../src/lib/panchayatUndivided";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const rd = (p: string) => JSON.parse(readFileSync(resolve(root, p), "utf8"));
const { values: v } = parseArgs({ options: { units: { type: "string" }, out: { type: "string" } } });
if (!v.units) { console.error("usage: panchayat-undivided --units <file.json> [--out <report.md>]"); process.exit(2); }

const input = rd(resolve(v.units)) as { fixture?: boolean; units: UndividedUnit[] };
const t = placeUndividedUnits(input.units, { AP: rd("data/generated/geo/lgd-AP.json") as UndividedLgd, TG: rd("data/generated/geo/lgd-TG.json") as UndividedLgd }, rd("data/generated/geo/district-crosswalk.json").pairs as CrosswalkPairs);
const c = t.counts;
console.log(`[panchayat-undivided] ${c.total} units: ${c.AP} in Andhra Pradesh, ${c.TG} in Telangana, ${c.unresolved} unresolved`);
for (const p of t.placements.filter((x) => !x.state)) console.log(`  unresolved: ${p.unit.name} (${p.unit.district}${p.unit.mandal ? `, ${p.unit.mandal}` : ""}): ${p.reason}`);
if (v.out) {
  const label = input.fixture ? "SAMPLE" : "Undivided-state";
  const cell = (s: string | null | undefined) => (s ?? "").replace(/\|/g, "\\|");
  writeFileSync(v.out, [
    `# ${label}: 2013 units placed in today's Andhra Pradesh and Telangana (${basename(v.units)})`, "",
    `${c.total} units: ${c.AP} Andhra Pradesh, ${c.TG} Telangana, ${c.unresolved} unresolved. A 2013 unit is not the same area as a unit of a later round.`, "",
    "| Unit | District (2013) | Mandal | State | Derived from | Reason unresolved |", "| --- | --- | --- | --- | --- | --- |",
    ...t.placements.map((p) => `| ${cell(p.unit.name)} | ${cell(p.unit.district)} | ${cell(p.unit.mandal)} | ${p.state ?? "unresolved"} | ${cell(p.evidence)} | ${p.reason ?? ""} |`), "",
  ].join("\n"), "utf8");
}
