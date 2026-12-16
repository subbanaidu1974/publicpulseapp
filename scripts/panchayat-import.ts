/**
 * S-212: import one approved panchayat results file.
 *   npx tsx scripts/panchayat-import.ts --mapping <mapping.json> (--input <file> | --url <approved url>) [--approvals <list.json>] [--out <dir>] [--dry-run]
 * Refuses anything not listed in data/reference/panchayat/approved-sources.json. See docs/PANCHAYAT_DATA.md.
 */
import { parseArgs } from "node:util";
import { runPanchayatPipeline } from "../pipeline/panchayat/run";
import { printMatch } from "./panchayat-match-summary";

const { values: v } = parseArgs({ options: { mapping: { type: "string" }, input: { type: "string" }, url: { type: "string" }, approvals: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean" } } });
if (!v.mapping) { console.error("usage: panchayat-import --mapping <file> (--input <file> | --url <url>) [--approvals <file>] [--out <dir>] [--dry-run]"); process.exit(2); }

runPanchayatPipeline({ mappingPath: v.mapping, inputPath: v.input, url: v.url, approvalsPath: v.approvals, outDir: v.out, dryRun: v["dry-run"] })
  .then((r) => {
    printMatch(r.file, "panchayat");
    console.log(`[panchayat] ${r.rows} unit rows accepted under approval ${r.approval}; ${r.written ? `written to ${r.written}` : "dry run, nothing written"}`);
    if (r.catalogued) console.log("[panchayat] manifest and docs/ATTRIBUTION.md updated; run npm run pipeline:validate");
  })
  .catch((e: Error) => { console.error(`[panchayat] refused: ${e.message}`); process.exit(1); });
