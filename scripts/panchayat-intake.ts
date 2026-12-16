/**
 * S-204 intake: import a results file the owner saved in data/panchayat-intake/, if the owner approved that exact file.
 *   npx tsx scripts/panchayat-intake.ts --hash <file>
 *   npx tsx scripts/panchayat-intake.ts --file <name-in-the-intake-folder> --mapping <mapping.json> [--dry-run]
 * See data/panchayat-intake/README.md. Everything else is the S-212 import (scripts/panchayat-import.ts).
 */
import { parseArgs } from "node:util";
import { hashOf, runIntake } from "../pipeline/panchayat/intake";
import { ROOT } from "../pipeline/io";
import { printMatch } from "./panchayat-match-summary";

const { values: v } = parseArgs({ options: { file: { type: "string" }, hash: { type: "string" }, mapping: { type: "string" }, "dry-run": { type: "boolean" } } });
if (v.hash) { console.log(hashOf(ROOT, v.hash)); process.exit(0); }
if (!v.file || !v.mapping) { console.error("usage: panchayat-intake --hash <file>  |  --file <name> --mapping <mapping.json> [--dry-run]"); process.exit(2); }

runIntake({ file: v.file, mappingPath: v.mapping, dryRun: v["dry-run"] })
  .then((r) => {
    printMatch(r.file, "panchayat-intake");
    console.log(`[panchayat-intake] ${r.rows} unit rows accepted under approval ${r.approval}; ${r.written ? `written to ${r.written}` : "dry run, nothing written"}`);
    if (r.catalogued) console.log("[panchayat-intake] manifest and docs/ATTRIBUTION.md updated; run npm run pipeline:validate");
  })
  .catch((e: Error) => { console.error(`[panchayat-intake] refused: ${e.message}`); process.exit(1); });
