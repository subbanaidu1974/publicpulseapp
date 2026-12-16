/** S-213: after an import or dry run, say how many of the rows join to the directory, so a bad column mapping shows before anything is loaded. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "../pipeline/io";
import { matchReport, matchSummary } from "../pipeline/panchayat/report";
import type { PanchayatFile } from "../src/lib/panchayat";

export function printMatch(file: PanchayatFile, tag: string): void {
  const lgd = JSON.parse(readFileSync(resolve(ROOT, `data/generated/geo/lgd-${file.state}.json`), "utf8"));
  for (const line of matchSummary(matchReport(file, file.state, lgd))) console.log(`[${tag}] ${line}`);
}
