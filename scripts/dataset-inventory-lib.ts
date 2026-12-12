/**
 * Inventory of the public datasets for the files-with-CDN versus MySQL decision (S-255). Pure functions over a directory tree: size, gzip size,
 * row count, and the query pattern each dataset is read with. The pattern table is a statement about how the app reads the data TODAY, kept here so
 * the decision record is regenerated from facts and a reviewer can argue with one table. Nothing is moved or loaded by anything in this file.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export type ReadPattern = "whole-file" | "keyed-lookup" | "range-or-aggregate" | "spatial-whole";
export interface PatternRule { prefix: string; pattern: ReadPattern; servedBy: string; note: string; /** when set, the file name must also match */ match?: RegExp }

/** First matching prefix wins. `servedBy` is the current behaviour, which the decision record starts from and a switch must default to. */
export const PATTERN_RULES: PatternRule[] = [
  { prefix: "data/generated/history/", pattern: "keyed-lookup", servedBy: "history store (SQLite file; MySQL when HISTORY_DB_URL is set)", note: "one seat or one party across elections; loaded by npm run history:build" },
  { prefix: "data/reference/history/", pattern: "range-or-aggregate", servedBy: "history store (SQLite file; MySQL when HISTORY_DB_URL is set)", note: "by-elections and party switches; loaded by npm run history:build" },
  { prefix: "data/reference/people/office-holders", pattern: "range-or-aggregate", servedBy: "history store (office-holder intervals, as of a date)", note: "who held an office on a date" },
  { prefix: "data/generated/elections", pattern: "keyed-lookup", servedBy: "memory (parsed once at start) and the history store", note: "result rows by seat, party and year" },
  { prefix: "data/generated/geo/", match: /\.geojson$|polygons-/, pattern: "spatial-whole", servedBy: "files in git, versioned (geo/versions.json); no geometry goes into a database", note: "boundaries are drawn whole by the map" },
  { prefix: "data/generated/geo/", pattern: "keyed-lookup", servedBy: "files in git, versioned (geo/versions.json); loading path not checked by this table", note: "name, point and code lists beside the geometry, looked up by unit" },
  { prefix: "data/generated/lsmap", pattern: "spatial-whole", servedBy: "files in git", note: "map layers" },
  { prefix: "data/generated/photos", pattern: "whole-file", servedBy: "files (loading path not checked by this table)", note: "images or image indexes" },
  { prefix: "data/generated/", pattern: "keyed-lookup", servedBy: "files (loading path not checked by this table)", note: "census, electors and similar tables, read by code or unit" },
  { prefix: "data/reference/", pattern: "whole-file", servedBy: "files (loading path not checked by this table)", note: "small reference lists" },
];

export interface DatasetRow { path: string; bytes: number; gzipBytes: number; rows: number | null; shape: string; pattern: ReadPattern; servedBy: string; note: string }

const SKIP = /\.(png|jpe?g|webp|gif|woff2?)$/i;

export function listFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  const base = path.join(root, dir);
  if (!fs.existsSync(base)) return out;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full); else if (!SKIP.test(e.name)) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(base);
  return out;
}

/** Row count and a short shape description for JSON, GeoJSON and NDJSON-free text; null rows when the file is not JSON. */
export function describeJson(text: string): { rows: number | null; shape: string } {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { rows: null, shape: "not JSON" }; }
  if (Array.isArray(v)) return { rows: v.length, shape: "array" };
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.type === "FeatureCollection" && Array.isArray(o.features)) return { rows: o.features.length, shape: "GeoJSON features" };
    let best: [string, number] | null = null;
    for (const [k, x] of Object.entries(o)) if (Array.isArray(x) && (!best || x.length > best[1])) best = [k, x.length];
    if (best) return { rows: best[1], shape: `object, largest array "${best[0]}"` };
    return { rows: Object.keys(o).length, shape: "object, keys" };
  }
  return { rows: null, shape: "scalar" };
}

export function ruleFor(file: string, rules: PatternRule[] = PATTERN_RULES): PatternRule {
  return rules.find((r) => file.startsWith(r.prefix) && (!r.match || r.match.test(file))) ?? { prefix: "", pattern: "whole-file", servedBy: "files", note: "no rule: add one to PATTERN_RULES" };
}

export function inventory(root: string, dirs = ["data/generated", "data/reference"], rules: PatternRule[] = PATTERN_RULES): DatasetRow[] {
  const rows: DatasetRow[] = [];
  for (const dir of dirs) for (const f of listFiles(root, dir)) {
    const buf = fs.readFileSync(path.join(root, f));
    const d = f.endsWith(".json") || f.endsWith(".geojson") ? describeJson(buf.toString("utf8")) : { rows: null, shape: "not parsed" };
    const r = ruleFor(f, rules);
    rows.push({ path: f, bytes: buf.length, gzipBytes: zlib.gzipSync(buf).length, rows: d.rows, shape: d.shape, pattern: r.pattern, servedBy: r.servedBy, note: r.note });
  }
  return rows;
}

/** Datasets worth a MySQL measurement: read by key or range, and big enough that a whole-file download is wasteful. */
export function candidatesForDatabase(rows: DatasetRow[], minBytes = 500_000): DatasetRow[] {
  return rows.filter((r) => (r.pattern === "keyed-lookup" || r.pattern === "range-or-aggregate") && r.bytes >= minBytes);
}

const kb = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + " MB" : n >= 1000 ? Math.round(n / 1000) + " KB" : n + " B");

/** The size and pattern section of a decision record, as markdown. Latency columns stay empty: they come from a measurement run, not from here. */
export function inventoryMarkdown(rows: DatasetRow[], opts: { minBytes?: number } = {}): string {
  const lines = ["| Dataset | Size | Gzip | Rows | Read pattern | Served today by | Candidate for MySQL |", "|---|---|---|---|---|---|---|"];
  const cand = new Set(candidatesForDatabase(rows, opts.minBytes).map((r) => r.path));
  for (const r of rows) lines.push(`| \`${r.path}\` | ${kb(r.bytes)} | ${kb(r.gzipBytes)} | ${r.rows ?? "n/a"} | ${r.pattern} | ${r.servedBy} | ${cand.has(r.path) ? "yes, measure" : "no"} |`);
  const total = rows.reduce((n, r) => n + r.bytes, 0);
  lines.push("", `${rows.length} files, ${kb(total)} in total (images are not listed).`);
  return lines.join("\n");
}
