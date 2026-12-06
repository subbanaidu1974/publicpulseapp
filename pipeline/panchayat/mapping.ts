/**
 * S-212: the column mapping that turns one approved results file into panchayat unit rows. The commissions' file layouts are unknown, so nothing here
 * guesses a layout: every field is named by the mapping, and a cell value the mapping does not explain stops the run.
 */
import { PANCHAYAT_LEVELS, RESERVATION_CATEGORIES, isForbiddenKey } from "../../src/lib/panchayat";
import type { PanchayatElection, PanchayatPhase, PanchayatUnit, ReservationCategory } from "../../src/lib/panchayat";
import { isStateCode } from "../../src/lib/states";
import type { StateCode } from "../../src/lib/states";

export const MAPPED_FIELDS = [
  "name", "district", "mandal", "lgdCode", "posts", "contested", "unopposed", "turnoutPct", "winnerName", "partyBacked", "party", "reservationCategory", "reservationWomen",
] as const;
export type MappedField = (typeof MAPPED_FIELDS)[number];

export interface PanchayatMapping {
  schema: 1;
  format: "csv" | "xlsx" | "json";
  /** XLSX only: sheet name. */
  sheet?: string;
  /** XLSX only: which non-empty row is the header (1 = the first). */
  headerRow?: number;
  /** JSON only: dot path to the array of row objects; omitted when the document itself is the array. */
  rowsPath?: string;
  state: StateCode;
  election: { id: string; level: PanchayatElection["level"]; year: number; period: string; scope?: string; phases?: PanchayatPhase[]; caveats?: string[] };
  /** field -> column header (CSV, XLSX) or key (JSON) in the input. */
  columns: Partial<Record<MappedField, string>>;
  /** field -> the same value for every row, for facts the file states once (for example one district per file). */
  constants?: Partial<Record<"district" | "mandal" | "posts", string | number>>;
  /** How the source writes yes/no and reservation categories. An empty cell always means "not stated". */
  values?: {
    unopposed?: Record<string, boolean>;
    reservationCategory?: Record<string, ReservationCategory>;
    reservationWomen?: Record<string, boolean>;
  };
}

export function validateMapping(raw: unknown): string[] {
  const p: string[] = [];
  if (!raw || typeof raw !== "object") return ["mapping is not an object"];
  const m = raw as Partial<PanchayatMapping>;
  if (m.schema !== 1) p.push("mapping.schema must be 1");
  if (m.format !== "csv" && m.format !== "xlsx" && m.format !== "json") p.push("mapping.format must be csv, xlsx or json");
  if (m.format === "xlsx" && !m.sheet) p.push("mapping.sheet is required for xlsx");
  if (m.headerRow !== undefined && (!Number.isInteger(m.headerRow) || m.headerRow < 1)) p.push("mapping.headerRow must be a whole number of at least 1");
  if (!m.state || !isStateCode(m.state)) p.push("mapping.state must be AP or TG");
  const e = m.election;
  if (!e || !e.id || !PANCHAYAT_LEVELS.includes(e.level) || !Number.isInteger(e.year) || typeof e.period !== "string") p.push("mapping.election needs id, level (gp, mptc, zptc), year and period");
  const cols = (m.columns ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(cols)) {
    if (!(MAPPED_FIELDS as readonly string[]).includes(k)) p.push(`mapping.columns.${k} is not a known field`);
    if (typeof v !== "string" || !v) p.push(`mapping.columns.${k} must name a column`);
    else if (isForbiddenKey(v)) p.push(`mapping.columns.${k} names '${v}', a voter-level or personal column`);
  }
  const constants = (m.constants ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(constants)) {
    if (!["district", "mandal", "posts"].includes(k)) p.push(`mapping.constants.${k} is not allowed (only district, mandal, posts)`);
    if (cols[k] !== undefined) p.push(`mapping.constants.${k} and mapping.columns.${k} cannot both be set`);
  }
  for (const req of ["name", "district", "posts"] as const) if (cols[req] === undefined && constants[req] === undefined) p.push(`mapping needs a column or constant for ${req}`);
  if (e?.level === "gp" && cols.party !== undefined) p.push("mapping.columns.party is for MPTC and ZPTC; gram panchayats are non-party (use partyBacked only where the source states backing)");
  for (const [k, table] of Object.entries(m.values ?? {})) {
    const ok = (v: unknown) => (k === "reservationCategory" ? RESERVATION_CATEGORIES.includes(v as ReservationCategory) : typeof v === "boolean");
    if (!["unopposed", "reservationCategory", "reservationWomen"].includes(k)) p.push(`mapping.values.${k} is not a known table`);
    else for (const [from, to] of Object.entries(table as Record<string, unknown>)) if (!ok(to)) p.push(`mapping.values.${k}['${from}'] has a bad target`);
  }
  for (const f of ["unopposed", "reservationCategory", "reservationWomen"] as const) if (cols[f] !== undefined && !m.values?.[f]) p.push(`mapping.values.${f} is required when that column is mapped`);
  return p;
}

const wholeNumber = (s: string): number | null => (/^\d+$/.test(s.replace(/,/g, "")) ? Number(s.replace(/,/g, "")) : null);
const percent = (s: string): number | null => (/^\d+(\.\d+)?%?$/.test(s) ? Number(s.replace("%", "")) : null);

/** Turn input rows into units. Any unexplained value is a problem; the caller refuses the whole file when the list is not empty. */
export function mapRows(rows: Record<string, string>[], headers: string[], m: PanchayatMapping): { units: PanchayatUnit[]; problems: string[] } {
  const problems: string[] = [];
  for (const [field, col] of Object.entries(m.columns)) if (!headers.includes(col!)) problems.push(`input has no column '${col}' (mapped to ${field})`);
  if (problems.length) return { units: [], problems };
  const units: PanchayatUnit[] = [];
  rows.forEach((row, i) => {
    const at = `row ${i + 1}`;
    const get = (f: MappedField): string => {
      const col = m.columns[f];
      if (col !== undefined) return (row[col] ?? "").trim();
      const c = (m.constants as Record<string, string | number> | undefined)?.[f];
      return c === undefined ? "" : String(c).trim();
    };
    const num = (f: "posts" | "contested" | "turnoutPct", parse: (s: string) => number | null): number | undefined => {
      const s = get(f);
      if (!s) return undefined;
      const n = parse(s);
      if (n === null) { problems.push(`${at}: ${f} '${s}' is not a number`); return undefined; }
      return n;
    };
    const lookup = <T>(f: "unopposed" | "reservationCategory" | "reservationWomen"): T | undefined => {
      const s = get(f);
      const table = (m.values?.[f] ?? {}) as Record<string, T>;
      if (Object.prototype.hasOwnProperty.call(table, s)) return table[s];
      if (s) problems.push(`${at}: ${f} value '${s}' is not listed in mapping.values.${f}`);
      return undefined;
    };
    const name = get("name"), district = get("district"), posts = num("posts", wholeNumber);
    if (!name || !district) problems.push(`${at}: name and district are required`);
    if (posts === undefined && !get("posts")) problems.push(`${at}: posts is required`);
    const u: PanchayatUnit = { name, district, posts: posts ?? 0 };
    const mandal = get("mandal"); if (mandal) u.mandal = mandal;
    const code = get("lgdCode");
    if (code) { if (/^\d+$/.test(code)) u.lgdCode = code; else problems.push(`${at}: lgdCode '${code}' is not a number`); }
    const contested = num("contested", wholeNumber); if (contested !== undefined) u.contested = contested;
    const turnout = num("turnoutPct", percent); if (turnout !== undefined) u.turnoutPct = turnout;
    const unopposed = lookup<boolean>("unopposed"); if (unopposed !== undefined) u.unopposed = unopposed;
    const category = lookup<ReservationCategory>("reservationCategory"), women = lookup<boolean>("reservationWomen");
    if (category !== undefined || women !== undefined) u.reservation = { ...(category !== undefined ? { category } : {}), ...(women !== undefined ? { women } : {}) };
    const winner = get("winnerName"), backed = get("partyBacked"), party = get("party");
    if (winner) u.winner = { name: winner, ...(backed ? { partyBacked: backed } : {}), ...(party ? { party } : {}) };
    else if (backed || party) problems.push(`${at}: a party is given without a winner name`);
    units.push(u);
  });
  if (!rows.length) problems.push("input has no data rows");
  return { units, problems };
}
