/**
 * Lists the public datasets with size, gzip size, rows and read pattern, as markdown for a decision record (S-255). Read-only.
 *   npx tsx scripts/dataset-inventory.ts [--json out.json] [--min-bytes 500000]
 * Latency per dataset comes from scripts/measure-datasets.ts (history reads, MEASURE_MYSQL_URL). The template is docs/backend/DATASET_DECISION_TEMPLATE.md.
 */
import fs from "node:fs";
import { candidatesForDatabase, inventory, inventoryMarkdown } from "./dataset-inventory-lib";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const min = Number(arg("min-bytes")) || 500_000;
const rows = inventory(process.cwd());
console.log(inventoryMarkdown(rows, { minBytes: min }));
console.log("\nCandidates to measure against MySQL: " + (candidatesForDatabase(rows, min).map((r) => r.path).join(", ") || "none"));
if (arg("json")) fs.writeFileSync(arg("json")!, JSON.stringify(rows, null, 2) + "\n");
