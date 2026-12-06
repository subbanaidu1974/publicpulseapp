/** S-212: read a CSV, XLSX or JSON results file into header names and string cells. Voter-level or personal columns stop the run before any row is used. */
import { readFileSync } from "node:fs";
import { isForbiddenKey, scanKeys } from "../../src/lib/panchayat";
import { parseCsv } from "../countday/sources";
import { xlsxRows } from "../xlsx";
import type { PanchayatMapping } from "./mapping";

export interface InputTable { headers: string[]; rows: Record<string, string>[] }

export class InputRefused extends Error {
  constructor(public problems: string[]) { super(problems.join("; ")); this.name = "InputRefused"; }
}

function table(headers: string[], body: string[][]): InputTable {
  const h = headers.map((x) => x.trim());
  const dup = h.filter((x, i) => x && h.indexOf(x) !== i);
  if (dup.length) throw new InputRefused([`input repeats the column name(s) ${[...new Set(dup)].join(", ")}`]);
  return { headers: h.filter(Boolean), rows: body.map((r) => Object.fromEntries(h.map((k, i) => [k, (r[i] ?? "").trim()]).filter(([k]) => k))) };
}

/** "A" -> 0, "Z" -> 25, "AA" -> 26. */
const colIndex = (letters: string) => [...letters].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1;

async function readXlsx(path: string, m: PanchayatMapping): Promise<InputTable> {
  const all: string[][] = [];
  for await (const row of xlsxRows(path, m.sheet!)) {
    const cells: string[] = [];
    for (const [k, v] of Object.entries(row)) cells[colIndex(k)] = v;
    if (cells.some((x) => x !== undefined)) all.push(Array.from(cells, (x) => x ?? ""));
  }
  const at = (m.headerRow ?? 1) - 1;
  if (!all[at]) throw new InputRefused(["input has no header row"]);
  return table(all[at], all.slice(at + 1));
}

function readJsonTable(text: string, m: PanchayatMapping): InputTable {
  let doc: unknown;
  try { doc = JSON.parse(text.replace(/^FEFF/, "")); } catch { throw new InputRefused(["input is not valid JSON"]); }
  const personal: string[] = [];
  scanKeys(doc, "$", personal);
  if (personal.length) throw new InputRefused(personal.slice(0, 10));
  let rows: unknown = doc;
  for (const part of (m.rowsPath ?? "").split(".").filter(Boolean)) rows = (rows as Record<string, unknown> | undefined)?.[part];
  if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw new InputRefused(["input rows are not a list of objects (check mapping.rowsPath)"]);
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r as object)))];
  const cell = (v: unknown, k: string): string => {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") throw new InputRefused([`input field '${k}' is nested; only plain values can be mapped`]);
    return String(v).trim();
  };
  return { headers, rows: (rows as Record<string, unknown>[]).map((r) => Object.fromEntries(headers.map((k) => [k, cell(r[k], k)]))) };
}

export async function readInput(path: string, m: PanchayatMapping): Promise<InputTable> {
  let t: InputTable;
  if (m.format === "xlsx") t = await readXlsx(path, m);
  else if (m.format === "json") t = readJsonTable(readFileSync(path, "utf8"), m);
  else {
    const all = parseCsv(readFileSync(path, "utf8").replace(/^FEFF/, ""));
    if (!all.length) throw new InputRefused(["input is empty"]);
    t = table(all[0], all.slice(1));
  }
  const personal = t.headers.filter(isForbiddenKey);
  if (personal.length) throw new InputRefused(personal.map((h) => `column '${h}': voter-level or personal field, the whole file is refused`));
  return t;
}
