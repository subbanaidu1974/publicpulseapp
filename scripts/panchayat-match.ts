/**
 * S-213: report how a panchayat unit file joins to the Local Government Directory (match rate, unmatched units, conflicts).
 *   npx tsx scripts/panchayat-match.ts [--units <units-ST.json>] [--lgd <lgd-ST.json>] [--json <report.json>]
 * Without --units it reads the sample file, whose numbers say nothing about real results.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, writeJson } from "../pipeline/io";
import { formatReport, matchReport } from "../pipeline/panchayat/report";
import { isStateCode } from "../src/lib/states";

const { values: v } = parseArgs({ options: { units: { type: "string" }, lgd: { type: "string" }, json: { type: "string" } } });
try {
  const raw = JSON.parse(readFileSync(resolve(v.units ?? resolve(ROOT, "e2e/fixtures/panchayat/units-TG.json")), "utf8"));
  const state = String(raw?.state);
  if (!isStateCode(state)) throw new Error("the file's state must be AP or TG");
  const lgd = JSON.parse(readFileSync(resolve(v.lgd ?? resolve(ROOT, `data/generated/geo/lgd-${state}.json`)), "utf8"));
  const report = matchReport(raw, state, lgd);
  process.stdout.write(formatReport(report));
  if (v.json) writeJson(resolve(v.json), report);
} catch (e) {
  console.error(`[panchayat-match] ${(e as Error).message}`);
  process.exit(1);
}
