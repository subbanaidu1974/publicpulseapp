/**
 * Writes data/reference/panchayat/place-crosswalk-<ST>.json from the loaded unit rows and the LGD directory (S-213).
 * Run after loading or changing units: npx tsx scripts/build-panchayat-crosswalk.ts TG
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { buildCrosswalk, MIN_SHARE, MIN_SHARED } from "../src/lib/panchayatCrosswalk";

const state = process.argv[2];
if (state !== "AP" && state !== "TG") throw new Error("usage: build-panchayat-crosswalk.ts AP|TG");
const unitsFile = `data/reference/panchayat/units-${state}.json`;
if (!existsSync(unitsFile)) throw new Error(`${unitsFile} is not there: load unit rows first`);
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const lgd = read(`data/generated/geo/lgd-${state}.json`);
const elections = read(unitsFile).elections.filter((e: { level: string }) => e.level === "gp").map((e: { units: never[] }) => e.units);
const pairs = buildCrosswalk(lgd, elections);
writeFileSync(`data/reference/panchayat/place-crosswalk-${state}.json`, JSON.stringify({
  schema: 1, state, lgdAsOf: lgd.asOf,
  rule: `A source mandal is paired when at least ${MIN_SHARED} and ${MIN_SHARE * 100}% of its village names are in one directory mandal and fewer than half as many in any other.`,
  pairs,
}, null, 1) + "\n");
console.log(`${pairs.length} mandal pairs written for ${state}`);
