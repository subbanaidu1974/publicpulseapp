/**
 * S-91: drop-in importer for an OPERATOR-SUPPLIED polling-station reference CSV (data/raw/pollingstations/<STATE>-*.csv, gitignored).
 * Accepts station number, name, AC number, part number, location text, optional lat/lon, source, asOf; rejects the whole file when it
 * carries voter-level columns (electoral-roll extract) and fails when any row is invalid. Electoral-roll PDFs are never read.
 * Output: data/generated/geo/polling-stations-<STATE>.json with per-file provenance (name, sha256, rows).
 * Usage: npx tsx scripts/import-pollingstations.ts --dry-run                    (check a received file, write nothing)
 *        npx tsx scripts/import-pollingstations.ts --source "<list name and URL>" --as-of YYYY-MM-DD
 * A real import needs both --source and --as-of: neither is guessed.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { STATES, isStateCode, type StateCode } from "../src/lib/states";
import { LegalGuardError, parseStationCsv, validateStations, type PollingStation } from "../pipeline/geo/pollingstations";
import { GEO_OUT, writeCompact } from "../pipeline/geo/util";
import { ROOT } from "../pipeline/io";

export function importPollingStations(rawDir: string, outDir: string, ctx: { source: string; asOf: string }): { state: StateCode; stations: number; files: number }[] {
  const out: { state: StateCode; stations: number; files: number }[] = [];
  if (!existsSync(rawDir)) return out;
  const byState = new Map<StateCode, { stations: PollingStation[]; files: { name: string; sha256: string; rows: number }[] }>();
  for (const name of readdirSync(rawDir).filter(f => /\.csv$/i.test(f)).sort()) {
    const st = name.slice(0, 2).toUpperCase();
    if (!isStateCode(st)) throw new Error(`${name}: file name must start with AP or TG (e.g. AP-polling-stations.csv)`);
    if (!statSync(join(rawDir, name)).isFile()) continue;
    const r = parseStationCsv(readFileSync(join(rawDir, name), "utf8"), ctx);
    if (r.rejected.length) throw new Error(`${name}: ${r.rejected.length} invalid row(s); first: row ${r.rejected[0].row}: ${r.rejected[0].errors.join("; ")}`);
    const bad = r.records.filter(s => s.acNo > STATES[st].assemblySeats);
    if (bad.length) throw new Error(`${name}: AC number ${bad[0].acNo} is above ${STATES[st].assemblySeats} (${st})`);
    const e = byState.get(st) ?? byState.set(st, { stations: [], files: [] }).get(st)!;
    e.stations.push(...r.records); e.files.push({ name, sha256: r.sha256, rows: r.rows });
  }
  for (const [state, e] of byState) {
    const dup = validateStations(e.stations);
    if (dup.length) throw new Error(`${state}: ${dup[0]}`);
    e.stations.sort((a, b) => a.acNo - b.acNo || a.stationNo.localeCompare(b.stationNo, "en", { numeric: true }));
    writeCompact(join(outDir, `polling-stations-${state}.json`), {
      schema: 1, state, asOf: e.stations.map(s => s.asOf).sort().pop(), provenance: "operator-supplied",
      note: "Polling-station reference list only (no voter-level data). Supplied by the operator from a public CEO/ECI list; see data/reference/pollingstations/README.md.",
      files: e.files, records: e.stations,
    }, 2);
    out.push({ state, stations: e.stations.length, files: e.files.length });
  }
  return out;
}

export interface FileCheck { name: string; state: StateCode | null; rows: number; accepted: number; refused: string | null; rejected: { row: number; errors: string[] }[] }
export interface StationCheck {
  files: FileCheck[];
  /** Per state with at least one accepted row: how many constituencies the rows cover, and which have none. */
  coverage: { state: StateCode; stations: number; acs: number; seats: number; missingAcs: number[] }[];
  duplicates: string[];
  ok: boolean;
}

/** Dry run: read every file the import would read and report all problems at once. Writes nothing. */
export function checkPollingStations(rawDir: string, ctx: { source: string; asOf: string }): StationCheck {
  const files: FileCheck[] = [];
  const byState = new Map<StateCode, PollingStation[]>();
  const names = existsSync(rawDir) ? readdirSync(rawDir).filter(f => /\.csv$/i.test(f)).sort() : [];
  for (const name of names) {
    if (!statSync(join(rawDir, name)).isFile()) continue;
    const st = name.slice(0, 2).toUpperCase();
    const f: FileCheck = { name, state: isStateCode(st) ? st : null, rows: 0, accepted: 0, refused: null, rejected: [] };
    files.push(f);
    if (!isStateCode(st)) { f.refused = "file name must start with AP or TG (e.g. AP-polling-stations.csv)"; continue; }
    try {
      const r = parseStationCsv(readFileSync(join(rawDir, name), "utf8"), ctx);
      const seats = STATES[st].assemblySeats;
      const good = r.records.filter(s => s.acNo <= seats);
      f.rows = r.rows; f.accepted = good.length;
      // row 0 is the duplicate summary; duplicates are reported once, across files, below
      f.rejected = r.rejected.filter(x => x.row > 0);
      for (const s of r.records.filter(x => x.acNo > seats)) f.rejected.push({ row: 0, errors: [`station ${s.stationNo}: AC number ${s.acNo} is above ${seats} (${st})`] });
      (byState.get(st) ?? byState.set(st, []).get(st)!).push(...good);
    } catch (e) {
      if (!(e instanceof LegalGuardError)) throw e;
      f.refused = e.message;
    }
  }
  const duplicates: string[] = [];
  const coverage = [...byState].filter(([, l]) => l.length).map(([state, list]) => {
    duplicates.push(...validateStations(list).map(d => `${state}: ${d}`));
    const acs = new Set(list.map(s => s.acNo));
    const seats = STATES[state].assemblySeats;
    return { state, stations: list.length, acs: acs.size, seats, missingAcs: Array.from({ length: seats }, (_, i) => i + 1).filter(n => !acs.has(n)) };
  });
  return { files, coverage, duplicates, ok: files.length > 0 && !duplicates.length && files.every(f => !f.refused && !f.rejected.length) };
}

export function formatCheck(c: StationCheck): string {
  const L: string[] = [];
  for (const f of c.files) {
    if (f.refused) { L.push(`${f.name}: REFUSED: ${f.refused}`); continue; }
    L.push(`${f.name}: ${f.rows} rows, ${f.accepted} accepted, ${f.rejected.length} problem(s)`);
    for (const r of f.rejected) L.push(`  ${r.row ? `row ${r.row}: ` : ""}${r.errors.join("; ")}`);
  }
  for (const d of c.duplicates) L.push(d);
  for (const s of c.coverage) L.push(`${s.state}: ${s.stations} stations in ${s.acs} of ${s.seats} constituencies${s.missingAcs.length ? `; none for AC ${s.missingAcs.join(", ")}` : ""}`);
  if (!c.files.length) L.push("nothing to check: put <STATE>-*.csv files in data/raw/pollingstations/ (see data/reference/pollingstations/README.md)");
  L.push(c.ok ? "All files pass. Nothing was written." : "Not ready to import. Nothing was written.");
  return L.join("\n");
}

if (process.argv[1] && /import-pollingstations\.ts$/.test(process.argv[1].split("\\").join("/"))) {
  const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const rawDir = join(ROOT, "data", "raw", "pollingstations");
  const source = arg("--source")?.trim(), asOf = arg("--as-of");
  if (process.argv.includes("--dry-run")) {
    // placeholders only so that rows can be validated; a dry run stores nothing
    const c = checkPollingStations(rawDir, { source: source || "dry run", asOf: asOf ?? "2000-01-01" });
    console.log(formatCheck(c));
    process.exit(c.ok ? 0 : 1);
  }
  if (!source || !asOf || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    console.error('[pollingstations] an import needs --source "<list name and URL>" and --as-of YYYY-MM-DD; use --dry-run to check files without them');
    process.exit(2);
  }
  try {
    const res = importPollingStations(rawDir, GEO_OUT, { source, asOf });
    if (!res.length) console.log("[pollingstations] nothing to import: put <STATE>-*.csv files in data/raw/pollingstations/ (see data/reference/pollingstations/README.md)");
    for (const r of res) console.log(`[pollingstations] ${r.state}: ${r.stations} stations from ${r.files} file(s). Now run npm run pipeline:manifest.`);
  } catch (e) {
    console.error(`[pollingstations] ${e instanceof LegalGuardError ? "LEGAL GUARD " : ""}${(e as Error).message}`);
    process.exit(1);
  }
}
