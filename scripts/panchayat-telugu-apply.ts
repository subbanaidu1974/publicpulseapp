/**
 * S-218: apply the returned native-Telugu review file to the app text.
 *   npx tsx scripts/panchayat-telugu-apply.ts <docs/data/panchayat-telugu-review.csv> [--partial] [--check]
 * Each non-empty "Reviewer's Telugu" replaces the Telugu of that key in src/components/analytics/analyticsText.ts (the `te` text only; English is never touched).
 * A file with any row whose "Reviewer's Telugu" is empty is REFUSED, because an empty cell does not say whether the draft was accepted. To accept a draft,
 * copy it into the cell. To apply only the filled rows and leave the rest as drafts, say so with --partial. --check reads and validates without writing.
 * After applying, run `npx tsx scripts/panchayat-telugu-review.ts` to regenerate the pack, and the tests.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "../pipeline/countday/sources";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEXT = path.join(root, "src/components/analytics/analyticsText.ts");

export class ReviewRefused extends Error {
  constructor(public problems: string[]) { super(problems.join("; ")); this.name = "ReviewRefused"; }
}
export interface ApplyResult { source: string; applied: string[]; leftAsDraft: string[] }

const TELUGU = /[ఀ-౿]/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Apply a review file to the source text of analyticsText.ts and return the new text; nothing is written here. */
export function applyReview(csvText: string, source: string, opts: { partial?: boolean } = {}): ApplyResult {
  const rows = parseCsv(csvText.replace(/^﻿/, ""));
  if (rows.length < 2) throw new ReviewRefused(["the review file has no rows"]);
  const head = rows[0].map((h) => h.trim());
  const col = (name: string) => head.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const iKey = col("key"), iRev = col("Reviewer's Telugu");
  if (iKey < 0 || iRev < 0) throw new ReviewRefused([`the review file must have the columns "key" and "Reviewer's Telugu"; found: ${head.join(", ")}`]);

  const problems: string[] = [];
  const filled: { key: string; telugu: string }[] = []; const empty: string[] = []; const seen = new Set<string>();
  for (const r of rows.slice(1)) {
    const key = (r[iKey] ?? "").trim(); const telugu = (r[iRev] ?? "").trim();
    if (!key.startsWith("an2.pn.") && key !== "an2.na") { problems.push(`row key '${key}' is not a panchayat string`); continue; }
    if (seen.has(key)) { problems.push(`key '${key}' appears twice`); continue; }
    seen.add(key);
    if (!telugu) { empty.push(key); continue; }
    if (!TELUGU.test(telugu)) problems.push(`${key}: the reviewer's text has no Telugu script`);
    filled.push({ key, telugu });
  }
  if (empty.length && !opts.partial) {
    throw new ReviewRefused([`${empty.length} row(s) have an empty "Reviewer's Telugu" (first: ${empty.slice(0, 3).join(", ")}). Fill them (copy the draft to accept it) or run with --partial to apply only the filled rows`]);
  }
  if (!filled.length) problems.push("no row has a reviewer's Telugu: nothing to apply");
  if (problems.length) throw new ReviewRefused(problems);

  // Only the Telugu table is edited: it starts at "const TE" and ends at the first line that is "};".
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const start = source.indexOf("const TE");
  const end = source.indexOf(`${eol}};`, start);
  if (start < 0 || end < 0) throw new ReviewRefused(["analyticsText.ts: the Telugu table was not found"]);
  let te = source.slice(start, end);
  const missing: string[] = [];
  for (const { key, telugu } of filled) {
    const line = new RegExp(`^(\\s*)"${esc(key)}":.*,\\s*$`, "m");
    if (!line.test(te)) { missing.push(key); continue; }
    te = te.replace(line, (_m, ind: string) => `${ind}${JSON.stringify(key)}: ${JSON.stringify(telugu)},`);
  }
  if (missing.length) throw new ReviewRefused([`no Telugu entry exists for: ${missing.join(", ")}`]);
  return { source: source.slice(0, start) + te + source.slice(end), applied: filled.map((f) => f.key), leftAsDraft: empty };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) { console.error("usage: panchayat-telugu-apply <review.csv> [--partial] [--check]"); process.exit(2); }
  try {
    const r = applyReview(fs.readFileSync(file, "utf8"), fs.readFileSync(TEXT, "utf8"), { partial: args.includes("--partial") });
    if (!args.includes("--check")) fs.writeFileSync(TEXT, r.source, "utf8");
    console.log(`[panchayat-telugu] ${r.applied.length} string(s) ${args.includes("--check") ? "would be applied" : "applied"}; ${r.leftAsDraft.length} left as drafts`);
  } catch (e) { console.error(`[panchayat-telugu] refused: ${(e as Error).message}`); process.exit(1); }
}
