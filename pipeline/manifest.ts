import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { GENERATED, ROOT, writeJson } from "./io";

/**
 * Dataset manifest: one entry per shipped data file (generated snapshots plus the hand-curated reference files) with
 * source URLs, licence keys (resolved against data/reference/licences.json), checksum, as-of date, row counts and
 * attribution text. API envelopes read `source` and `asOf` from it; `pipeline:validate` fails on any mismatch.
 */

export interface ManifestEntry {
  id: string;
  /** repo-relative path with forward slashes */
  path: string;
  bytes: number;
  /** sha256 of the file content with CRLF normalised to LF (stable across git autocrlf checkouts) */
  sha256: string;
  rows: number;
  asOf: string | null;
  provenance: string;
  demo: boolean;
  sources: string[];
  licences: string[];
  attribution: string;
}
export interface Manifest { schema: 1; datasets: ManifestEntry[] }

export const REFERENCE_FILES = ["data/reference/parties.json", "data/reference/alliances.json", "data/reference/panchayat/results-AP.json", "data/reference/panchayat/results-TG.json"] as const;
export const MANIFEST_NAME = "manifest.json";

/** S-212: panchayat unit-level files, listed only when the pipeline has written one from an approved source (none exists yet). */
export const OPTIONAL_UNIT_FILES = ["data/reference/panchayat/units-AP.json", "data/reference/panchayat/units-TG.json"] as const;

type UnitSource = { publisher?: string; url?: string; licenceKey?: string; retrieved?: string };
function unitEntry(root: string, rel: string): ManifestEntry {
  const abs = resolve(root, rel);
  const json = JSON.parse(readFileSync(abs, "utf8")) as { source?: UnitSource; otherSources?: UnitSource[]; elections?: { units?: unknown[] }[] };
  const sources = [json.source, ...(json.otherSources ?? [])].filter((x): x is UnitSource => !!x);
  const uniq = (a: (string | undefined)[]) => [...new Set(a.filter((x): x is string => !!x))];
  const keys = uniq(sources.map((x) => x.licenceKey));
  const st = rel.slice(-7, -5);
  return {
    id: `panchayat-units-${st.toLowerCase()}`, path: rel, bytes: statSync(abs).size, sha256: sha256Of(abs),
    rows: (json.elections ?? []).reduce((n, e) => n + (e.units?.length ?? 0), 0),
    asOf: uniq(sources.map((x) => x.retrieved)).sort().pop() ?? null, provenance: "approved-source", demo: false,
    sources: uniq(sources.map((x) => x.url)),
    // Every source needs its own licence key: if one is missing the entry gets none, and verifyManifest then fails, which is intended.
    licences: keys.length && sources.every((x) => x.licenceKey) ? [...keys, "project-derived"] : [],
    attribution: `Panchayat unit-level results for ${st}: ${uniq(sources.map((x) => x.publisher)).join("; ")}. Reformatted by People Pulse from approved sources.`,
  };
}

interface Rule {
  match: RegExp; id: (p: string) => string; sources: string[]; licences: string[]; attribution: string; asOf?: string;
}

const LGD = "https://ramseraph.github.io/opendata/lgd/data/metadata.json";
const DATAMEET = "https://github.com/datameet/maps";
const CENSUS_SRC = ["https://censusindia.gov.in/nada/index.php/catalog/123", "https://censusindia.gov.in/nada/index.php/catalog/6723"];
const CENSUS_ATTR = "Source: Census of India 2011, Office of the Registrar General and Census Commissioner, India (District Census Handbooks village and town directories; Primary Census Abstract for literacy). Derived rollups by People Pulse.";

const RULES: Rule[] = [
  { match: /^elections\.json$/, id: () => "elections", sources: ["https://lokdhaba.ashoka.edu.in/", "https://results.eci.gov.in/", "https://github.com/in-rolls/eci_results"],
    licences: ["tcpd-nc", "eci-statistical-reports", "in-rolls-eci-results"],
    attribution: "Election results: Election Commission of India; compiled by TCPD (Trivedi Centre for Political Data, Ashoka University) Lok Dhaba, and ECI results via in-rolls/eci_results. TCPD data is for non-commercial use with citation." },
  { match: /^history\/prebifurcation\.json$/, id: () => "history-prebifurcation", sources: ["https://lokdhaba.ashoka.edu.in/", "https://github.com/tcpd/tcpd-ld-data-archive"],
    licences: ["tcpd-nc"],
    attribution: "Pre-2014 results for undivided Andhra Pradesh (assembly 2009, Lok Sabha 2009 and 2014): Election Commission of India, compiled by TCPD (Trivedi Centre for Political Data, Ashoka University) Lok Dhaba, for non-commercial use with citation. Split onto today's AP and TG seats by People Pulse using the 2008 delimitation order; not like-for-like with later elections." },
  { match: /^electors-ac\.json$/, id: () => "electors-ac", sources: ["https://www.eci.gov.in/eci-backend/public/all_files/GE-2024-statistical-report/15-Assembly-SegmentWise-Information-Electors.pdf"],
    licences: ["eci-statistical-reports"], attribution: "Electors by assembly constituency: Election Commission of India, General Election 2024 statistical report (table 15). Counts only, as on the rolls used for the 2024 election.", asOf: "2024" },
  { match: /^census\.json$/, id: () => "census-districts", sources: CENSUS_SRC, licences: ["census-orgi-2011"], attribution: CENSUS_ATTR, asOf: "2011-03-01" },
  { match: /^census-subdistricts\.json$/, id: () => "census-subdistricts", sources: CENSUS_SRC, licences: ["census-orgi-2011"], attribution: CENSUS_ATTR, asOf: "2011-03-01" },
  { match: /^census-units\.json$/, id: () => "census-villages-towns", sources: CENSUS_SRC, licences: ["census-orgi-2011"], attribution: CENSUS_ATTR, asOf: "2011-03-01" },
  { match: /^geo\/mandal-(AP|TG)\.geojson$/, id: p => `geo-${p.slice(4, -8)}`, sources: ["https://www.openstreetmap.org/copyright", "https://www.wikidata.org/", LGD], licences: ["odbl", "wikidata-cc0", "lgd-public", "project-derived"],
    attribution: "Mandal boundaries: (c) OpenStreetMap contributors, ODbL 1.0, simplified and joined to LGD mandal codes by People Pulse (only units matched with confidence >= 0.8)." },
  { match: /^geo\/mandal-coverage\.json$/, id: () => "geo-mandal-coverage", sources: ["https://www.openstreetmap.org/copyright", "https://www.wikidata.org/", LGD], licences: ["odbl", "project-derived"], attribution: "Mandal polygon coverage report generated by People Pulse from OpenStreetMap (ODbL) and Wikidata (CC0) joined to LGD." },
  { match: /^geo\/village-points-wikidata-(AP|TG)\.json$/, id: p => `geo-village-points-wikidata-${p.slice(-7, -5)}`, sources: ["https://www.wikidata.org/", LGD], licences: ["wikidata-cc0", "lgd-public", "project-derived"],
    attribution: "Village locations: Wikidata (CC0), joined to LGD village codes by Census 2011 code by People Pulse. Approximate points, not boundaries." },
  { match: /^geo\/village-points-osm-(AP|TG)\.json$/, id: p => `geo-village-points-osm-${p.slice(-7, -5)}`, sources: ["https://www.openstreetmap.org/copyright", LGD], licences: ["odbl", "lgd-public", "project-derived"],
    attribution: "Village locations: (c) OpenStreetMap contributors, ODbL 1.0, joined to LGD village codes by name by People Pulse (gap fill only; approximate points)." },
  { match: /^geo\/village-points-coverage\.json$/, id: () => "geo-village-points-coverage", sources: ["https://www.openstreetmap.org/copyright", "https://www.wikidata.org/", LGD], licences: ["odbl", "wikidata-cc0", "project-derived"], attribution: "Village point coverage report generated by People Pulse from Wikidata (CC0) and OpenStreetMap (ODbL) joined to LGD." },
  { match: /^geo\/villages-shrug\/polygons-(AP|TG)\.json$/, id: p => `geo-villages-shrug-${p.slice(-7, -5)}`, sources: ["https://www.devdatalab.org/shrug", LGD], licences: ["shrug-cc-by-nc-sa", "lgd-public", "census-orgi-2011", "project-derived"],
    attribution: "Village boundaries: SHRUG, Development Data Lab, CC BY-NC-SA 4.0, 2011 Census based; for non-commercial use. Simplified and joined to LGD villages by Census 2011 village code by People Pulse. Derived file: offered under CC BY-NC-SA 4.0.", asOf: "2011-03-01" },
  { match: /^geo\/villages-shrug\/coverage\.json$/, id: () => "geo-villages-shrug-coverage", sources: ["https://www.devdatalab.org/shrug", LGD], licences: ["shrug-cc-by-nc-sa", "project-derived"],
    attribution: "SHRUG village polygon join report generated by People Pulse (CC BY-NC-SA 4.0 source).", asOf: "2011-03-01" },
  { match: /^geo\/versions\.json$/, id: () => "geo-versions", sources: [DATAMEET, LGD], licences: ["project-derived"], attribution: "Boundary version registry generated by People Pulse (delimitation sets with validity dates and checksums)." },
  { match: /^geo\/polling-stations-(AP|TG)\.json$/, id: p => `geo-polling-stations-${p.slice(-7, -5)}`, sources: ["https://ceoandhra.nic.in/", "https://ceotelangana.nic.in/"], licences: ["ceo-polling-station-list"], attribution: "Polling-station reference list (station number, name, location) supplied by the operator from a public CEO/ECI list. No voter-level data." },
  { match: /^geo\/(ac|district)-(AP|TG)\.geojson$/, id: p => `geo-${p.slice(4, -8)}`, sources: [DATAMEET, LGD], licences: ["datameet-cc-by-2.5-in", "lgd-public", "project-derived"],
    attribution: "Constituency boundaries: DataMeet (CC BY 2.5 India), modified. Districts: dissolved from AC polygons (approximate) with LGD names." },
  { match: /^geo\/pc-(AP|TG)\.geojson$/, id: p => `geo-${p.slice(4, -8)}`, sources: [DATAMEET], licences: ["datameet-cc0"], attribution: "Parliamentary constituency boundaries: DataMeet (CC0)." },
  { match: /^geo\/(ac-link|ac-units|lgd-AP|lgd-TG|district-crosswalk)\.json$/, id: p => `geo-${p.slice(4, -5)}`, sources: [LGD], licences: ["lgd-public", "project-derived"],
    attribution: "Source: Local Government Directory, Government of India, via the ramseraph/opendata mirror." },
  { match: /^lsmap\/segments\.json$/, id: () => "lsmap-segments", sources: [LGD], licences: ["lgd-public", "project-derived"],
    attribution: "Lok Sabha to assembly segment mapping derived by People Pulse from LGD / ECI 2008 delimitation tables." },
  { match: /^geo\/village-names-te-AP\.json$/, id: () => "geo-village-names-te-ap", sources: ["https://www.wikidata.org/"], licences: ["wikidata-cc0"], attribution: "Telugu village names for Andhra Pradesh: Wikidata (CC0), matched by Census 2011 code." },
  { match: /^geo\/village-labels-(AP|TG)\.json$/, id: p => `geo-village-labels-${p.slice(-7, -5).toLowerCase()}`, sources: ["https://www.openstreetmap.org/copyright", "https://www.wikidata.org/", LGD], licences: ["odbl", "wikidata-cc0", "lgd-public", "project-derived"], attribution: "Telugu village names for the map: LGD directory and Wikidata (CC0); locations Wikidata (CC0) and (c) OpenStreetMap contributors, ODbL." },
  { match: /^geo\/places-(AP|TG)\.json$/, id: p => `geo-places-${p.slice(-7, -5).toLowerCase()}`, sources: ["https://www.wikidata.org/"], licences: ["wikidata-cc0"], attribution: "Telugu town names for the map: Wikidata (CC0)." },
  { match: /^photos\/(index|leaders)\.json$/, id: p => `photos-${p.slice(7, -5)}`, sources: ["https://commons.wikimedia.org/"], licences: ["wikimedia-cc-by-sa", "godl-india", "wikidata-cc0"], attribution: "Photos of winning candidates and party heads: Wikimedia Commons, each under the free licence and credit recorded beside it (CC0, public domain, CC BY, CC BY-SA or GODL-India). The credit must be shown with each photo." },
  { match: /^geo\/names-te\.json$/, id: () => "geo-names-te", sources: ["https://www.wikidata.org/", LGD], licences: ["wikidata-cc0", "lgd-public"], attribution: "Telugu names: Wikidata (CC0) and LGD." },
  { match: /^geo\/(boundaries-report|review)\.json$/, id: p => `geo-${p.slice(4, -5)}`, sources: [DATAMEET, LGD], licences: ["project-derived"], attribution: "Boundary build report generated by People Pulse." },
];

const REF_RULES: Record<string, Omit<Rule, "match" | "id">> = {
  "data/reference/parties.json": {
    sources: ["https://www.wikidata.org/", "https://commons.wikimedia.org/"],
    licences: ["wikidata-cc0", "wikimedia-cc-by-sa", "project-derived"],
    attribution: "Party registry curated by People Pulse; names and QIDs from Wikidata (CC0); flag and symbol files from Wikimedia Commons with per-file author and licence.",
  },
  "data/reference/alliances.json": {
    sources: ["https://en.wikipedia.org/wiki/2024_Andhra_Pradesh_Legislative_Assembly_election", "https://en.wikipedia.org/wiki/2023_Telangana_Legislative_Assembly_election"],
    licences: ["wikipedia-cc-by-sa", "project-derived"],
    attribution: "Alliance records compiled from English Wikipedia election articles (each record cites its pages).",
  },
  "data/reference/panchayat/results-AP.json": {
    sources: ["https://en.wikipedia.org/wiki/2021_Andhra_Pradesh_local_elections", "https://en.wikipedia.org/wiki/2014_Andhra_Pradesh_rural_local_bodies_elections", "https://telanganatoday.com/tdp-led-coalition-sweeps-andhra-pradesh-local-body-polls-with-massive-majority"],
    licences: ["wikipedia-cc-by-sa", "news-reports-facts", "project-derived"],
    attribution: "Andhra Pradesh panchayat election totals (gram panchayat 2021; ZPTC and MPTC 2014) compiled from English Wikipedia (CC BY-SA 4.0), and ZPTC and MPTC 2026 from news reports checked against each other (numbers only, links beside each election). Secondary sources, not State Election Commission data.",
  },
  "data/reference/panchayat/results-TG.json": {
    sources: ["https://en.wikipedia.org/wiki/2019_Telangana_local_elections", "https://en.wikipedia.org/wiki/2014_Andhra_Pradesh_rural_local_bodies_elections", "https://www.thenewsminute.com/telangana/telangana-congress-wins-majority-gram-panchayats-in-third-phase"],
    licences: ["wikipedia-cc-by-sa", "news-reports-facts", "project-derived"],
    attribution: "Telangana panchayat election totals (gram panchayat, ZPTC and MPTC 2019; ZPTC and MPTC 2014 for the Telangana districts) compiled from English Wikipedia (CC BY-SA 4.0), and gram panchayat 2025 from news reports (numbers only, a range where reports disagree, links beside the election). Secondary sources, not State Election Commission data.",
  },
};

export function sha256Of(path: string): string {
  const text = readFileSync(path).toString("latin1").replace(/\r\n/g, "\n");
  return createHash("sha256").update(Buffer.from(text, "latin1")).digest("hex");
}

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

const ROW_KEYS = ["results", "districts", "subDistricts", "units", "rows", "features", "records", "parties", "villages", "sets"];
function summarise(json: unknown): { rows: number; asOf: string | null; provenance: string | null } {
  if (Array.isArray(json)) return { rows: json.length, asOf: null, provenance: null };
  const o = (json ?? {}) as Record<string, unknown>;
  const key = ROW_KEYS.find(k => Array.isArray(o[k]));
  const asOf = typeof o.asOf === "string" ? o.asOf : null;
  const provenance = typeof o.provenance === "string" ? o.provenance : typeof o.generator === "string" ? o.generator : null;
  return { rows: key ? (o[key] as unknown[]).length : Object.keys(o).length, asOf, provenance };
}

/** Build the manifest for a generated-data directory (default data/generated) plus the reference files under `root`. */
export function buildManifest(genDir: string = GENERATED, root: string = ROOT): Manifest {
  const datasets: ManifestEntry[] = [];
  for (const rel of walk(genDir)) {
    if (rel === MANIFEST_NAME || !rel.endsWith(".json") && !rel.endsWith(".geojson")) continue;
    const rule = RULES.find(r => r.match.test(rel));
    const abs = resolve(genDir, rel);
    const json = JSON.parse(readFileSync(abs, "utf8"));
    const s = summarise(json);
    const prov = (rule?.id(rel) === "elections" && typeof json.provenance === "string") ? json.provenance : s.provenance;
    const maxYear = rule?.id(rel) === "elections" && Array.isArray(json.results) ? String(Math.max(...json.results.map((r: { year: number }) => r.year))) : null;
    datasets.push({
      id: rule ? rule.id(rel) : `unclassified-${rel.replace(/[^a-z0-9]+/gi, "-")}`,
      path: `data/generated/${rel}`,
      bytes: statSync(abs).size,
      sha256: sha256Of(abs),
      rows: s.rows,
      asOf: s.asOf ?? rule?.asOf ?? (maxYear ? `${maxYear} (latest election in file)` : null),
      provenance: prov ?? "unknown",
      demo: s.provenance === "demo" || json.provenance === "demo",
      sources: rule?.sources ?? [],
      licences: rule?.licences ?? ["project-derived"],
      attribution: rule?.attribution ?? "Unclassified dataset: add a rule in pipeline/manifest.ts.",
    });
  }
  for (const rel of REFERENCE_FILES) {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) continue;
    const json = JSON.parse(readFileSync(abs, "utf8"));
    const s = summarise(json);
    const r = REF_RULES[rel];
    datasets.push({
      id: rel.includes("parties") ? "parties" : rel.includes("panchayat") ? `panchayat-${rel.slice(-7, -5).toLowerCase()}` : "alliances", path: rel, bytes: statSync(abs).size, sha256: sha256Of(abs), rows: s.rows,
      asOf: s.asOf, provenance: "hand-curated", demo: false, ...r,
    });
  }
  for (const rel of OPTIONAL_UNIT_FILES) if (existsSync(resolve(root, rel))) datasets.push(unitEntry(root, rel));
  datasets.sort((a, b) => a.id.localeCompare(b.id));
  return { schema: 1, datasets };
}

export function writeManifest(genDir: string = GENERATED, root: string = ROOT): Manifest {
  const m = buildManifest(genDir, root);
  writeJson(resolve(genDir, MANIFEST_NAME), m);
  return m;
}

const fileFor = (genDir: string, root: string, path: string) =>
  path.startsWith("data/generated/") ? resolve(genDir, path.slice("data/generated/".length)) : resolve(root, path);

export function loadLicenceKeys(root: string = ROOT): string[] {
  const p = resolve(root, "data/reference/licences.json");
  return existsSync(p) ? Object.keys(JSON.parse(readFileSync(p, "utf8")).licences ?? {}) : [];
}

/**
 * Check a manifest against disk: every dataset file listed, checksums equal, licence keys registered.
 * `requireAll` also requires every file under genDir (and the reference files) to have an entry.
 */
export function verifyManifest(genDir: string = GENERATED, root: string = ROOT): string[] {
  const errs: string[] = [];
  const mp = resolve(genDir, MANIFEST_NAME);
  if (!existsSync(mp)) return [`${MANIFEST_NAME} missing (run npm run pipeline:manifest)`];
  const m = JSON.parse(readFileSync(mp, "utf8")) as Manifest;
  const keys = new Set(loadLicenceKeys(root));
  const listed = new Set<string>();
  for (const d of m.datasets) {
    listed.add(d.path);
    const f = fileFor(genDir, root, d.path);
    if (!existsSync(f)) { errs.push(`manifest: ${d.path} listed but missing on disk`); continue; }
    if (sha256Of(f) !== d.sha256) errs.push(`manifest: checksum mismatch for ${d.path} (re-run pipeline:manifest after regenerating data)`);
    if (!d.licences?.length) errs.push(`manifest: ${d.id} has no licence key`);
    for (const k of d.licences ?? []) if (!keys.has(k)) errs.push(`manifest: ${d.id} uses licence key '${k}' that is not in data/reference/licences.json`);
    if (!d.sources?.length && d.provenance !== "hand-curated") errs.push(`manifest: ${d.id} has no source URL`);
  }
  for (const rel of walk(genDir)) {
    if (rel === MANIFEST_NAME || !rel.endsWith(".json") && !rel.endsWith(".geojson")) continue;
    if (!listed.has(`data/generated/${rel}`)) errs.push(`manifest: data/generated/${rel} has no manifest entry`);
  }
  for (const rel of [...REFERENCE_FILES, ...OPTIONAL_UNIT_FILES]) if (existsSync(resolve(root, rel)) && !listed.has(rel)) errs.push(`manifest: ${rel} has no manifest entry`);
  return errs;
}

/** NC / SA / do-not-ship constraints used by shipped datasets, for the human-decision list. */
export function licenceDecisions(root: string = ROOT, genDir: string = GENERATED): { key: string; status: string; constraints: string[]; decision: string; datasets: string[] }[] {
  const reg = JSON.parse(readFileSync(resolve(root, "data/reference/licences.json"), "utf8")).licences as Record<string, { status: string; constraints: string[]; needsDecision: boolean; decision?: string }>;
  const m = existsSync(resolve(genDir, MANIFEST_NAME)) ? (JSON.parse(readFileSync(resolve(genDir, MANIFEST_NAME), "utf8")) as Manifest) : { datasets: [] as ManifestEntry[] };
  return Object.entries(reg).filter(([, v]) => v.needsDecision).map(([key, v]) => ({
    key, status: v.status, constraints: v.constraints, decision: v.decision ?? "", datasets: m.datasets.filter(d => d.licences.includes(key)).map(d => d.id),
  }));
}
