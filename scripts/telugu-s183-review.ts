/**
 * Native-Telugu review sheet for S-183: the ministerial portfolio names, the office-holder screens, and the e-mail account screens and
 * code message of S-165 and S-167. (S-166's demo panel is English only and never appears on the live site.)
 * Writes docs/data/telugu-s183-review.csv (UTF-8 with BOM, opens in Excel). It changes no user-visible string and never overwrites a
 * sheet in which a reviewer has written something. Run: npx tsx scripts/telugu-s183-review.ts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CIVIC_TEXT } from "../src/components/civic/civicText";
import { PEOPLE_TEXT } from "../src/components/people/peopleText";

export interface Row { key: string; where: string; english: string; telugu: string }

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SHEET = path.join(root, "docs/data/telugu-s183-review.csv");
export const HEAD = ["key", "where it appears", "English", "Telugu (machine-drafted)", "Reviewer's Telugu", "Reviewer's notes"];
const EMAIL_KEY = /^c\.(email($|\.)|addphone\.|noPhone$|usePhone$|useEmail$|login\.wrongEmail$)/;

export function collectRows(): Row[] {
  const rows: Row[] = [];
  const portfolios = (JSON.parse(fs.readFileSync(path.join(root, "data/reference/people/portfolio-te.json"), "utf8")) as { terms: Record<string, string> }).terms;
  for (const [english, telugu] of Object.entries(portfolios)) rows.push({ key: `portfolio:${english}`, where: "ministerial portfolio names", english, telugu });
  const add = (dict: { en: Record<string, string>; te: Record<string, string> }, match: RegExp, where: string) => {
    for (const key of Object.keys(dict.en).filter((k) => match.test(k))) rows.push({ key, where, english: dict.en[key], telugu: dict.te[key] ?? "" });
  };
  add(PEOPLE_TEXT, /^ppl\.leaders\./, "office holders and party leaders screen");
  add(CIVIC_TEXT, EMAIL_KEY, "e-mail sign-up, sign-in and add-phone screens");
  const mail = /\\n(పీపుల్[^`]*)`;/.exec(fs.readFileSync(path.join(root, "server/civic/identity/email.ts"), "utf8"));
  if (!mail) throw new Error("the Telugu part of the code e-mail was not found in server/civic/identity/email.ts");
  rows.push({
    key: "email.code.message", where: "code e-mail (server/civic/identity/email.ts)",
    english: "People Pulse code: <code>. Valid for 5 minutes. Do not share it. If you did not ask for this, ignore this message.",
    telugu: mail[1].replace("${code}", "<code>").replace(/\\n/g, " "),
  });
  return rows;
}

const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
export const renderCsv = (rows: Row[]): string => "﻿" + [HEAD, ...rows.map((r) => [r.key, r.where, r.english, r.telugu, "", ""])].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

/** Rows of the sheet as written by renderCsv or saved again by a spreadsheet (quoted or bare cells, no line breaks inside a cell). */
export function parseCsv(text: string): string[][] {
  return text.replace(/^﻿/, "").split(/\r?\n/).filter(Boolean).map((line) =>
    [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2] ?? "")));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (fs.existsSync(SHEET) && parseCsv(fs.readFileSync(SHEET, "utf8")).slice(1).some((r) => (r[4] ?? "").trim() || (r[5] ?? "").trim())) {
    console.error("refused: the sheet holds a reviewer's entries. Move it aside before making a new one.");
    process.exit(1);
  }
  const rows = collectRows();
  fs.writeFileSync(SHEET, renderCsv(rows), "utf8");
  console.log(`Wrote ${rows.length} rows to docs/data/telugu-s183-review.csv`);
}
