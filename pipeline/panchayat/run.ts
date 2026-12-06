/**
 * S-212: turn one approved file (local, or fetched from an approved URL) into data/reference/panchayat/units-<ST>.json.
 * Refuses anything unapproved, any voter-level field, any unexplained value, and an unregistered licence. A sample approval (`fixture: true`) can never
 * write under data/ and never touches the manifest or the attribution page.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { validatePanchayatFile } from "../../src/lib/panchayat";
import type { PanchayatElection, PanchayatFile, PanchayatSource } from "../../src/lib/panchayat";
import { ROOT, writeJson } from "../io";
import { loadLicenceKeys, writeManifest } from "../manifest";
import { renderAttribution } from "../../scripts/gen-attribution";
import { approvalForFile, approvalForUrl, loadApprovals, sha256Hex, sourceFrom } from "./approvals";
import type { Approval } from "./approvals";
import { fetchApproved } from "./fetch";
import type { FetchOptions } from "./fetch";
import { InputRefused, readInput } from "./input";
import { mapRows, validateMapping } from "./mapping";
import type { PanchayatMapping } from "./mapping";

export interface RunOptions {
  mappingPath: string;
  /** Exactly one of inputPath (a file already on disk) and url (fetched). */
  inputPath?: string;
  url?: string;
  /** Repository root: approvals, licence register, manifest and attribution live under it. */
  root?: string;
  approvalsPath?: string;
  outDir?: string;
  /** YYYY-MM-DD recorded as the retrieval date of a fetch. */
  today?: string;
  dryRun?: boolean;
  fetch?: FetchOptions;
}
export interface RunResult { written: string | null; file: PanchayatFile; rows: number; approval: string; catalogued: boolean }

const within = (child: string, parent: string) => { const r = relative(resolve(parent), resolve(child)); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

const key = (s: PanchayatSource) => `${s.publisher}|${s.url}`;

/** Put one election into a state file, keeping every election's own source. */
export function mergeElection(existing: PanchayatFile | null, state: PanchayatFile["state"], election: PanchayatElection, source: PanchayatSource, fixture: boolean): PanchayatFile {
  if (existing && !!existing.fixture !== fixture) throw new InputRefused(["sample data and real data cannot share a file"]);
  const older = (existing?.elections ?? []).filter((e) => e.id !== election.id).map((e) => ({ ...e, unitSource: e.unitSource ?? existing!.source }));
  const elections = [...older, { ...election, unitSource: source }].sort((a, b) => a.year - b.year || a.id.localeCompare(b.id));
  const others = new Map(elections.map((e) => [key(e.unitSource!), e.unitSource!]));
  others.delete(key(source));
  return { state, source, ...(others.size ? { otherSources: [...others.values()] } : {}), elections, ...(fixture ? { fixture: true } : {}) };
}

export async function runPanchayatPipeline(o: RunOptions): Promise<RunResult> {
  if (!o.inputPath === !o.url) throw new InputRefused(["give exactly one of an input file or an approved URL"]);
  const root = o.root ?? ROOT;
  const reference = resolve(root, "data/reference/panchayat");
  const outDir = resolve(o.outDir ?? reference);
  const mapping = JSON.parse(readFileSync(o.mappingPath, "utf8")) as PanchayatMapping;
  const bad = validateMapping(mapping);
  if (bad.length) throw new InputRefused(bad);
  const committed = join(reference, "approved-sources.json");
  // Only the committed approvals list can authorise a write into the shipped data; another list is for dry runs and scratch folders.
  if (!o.dryRun && o.approvalsPath && resolve(o.approvalsPath) !== resolve(committed) && [root, ROOT].some((r) => within(outDir, resolve(r, "data")))) {
    throw new InputRefused(["writing under data/ is only allowed with the committed approvals list (data/reference/panchayat/approved-sources.json)"]);
  }
  const approvals = loadApprovals(o.approvalsPath ?? committed);

  let bytes: Buffer, approval: Approval | null, retrieved: string;
  if (o.url) {
    // The approval is checked before anything is sent.
    approval = approvalForUrl(approvals, mapping.state, o.url);
    if (!approval) throw new InputRefused([`${o.url} is not approved for ${mapping.state}; nothing was fetched`]);
    bytes = await fetchApproved(o.url, o.fetch);
    retrieved = o.today ?? new Date().toISOString().slice(0, 10);
    if (approval.sha256 && approval.sha256 !== sha256Hex(bytes)) throw new InputRefused(["the fetched file is not the approved one (sha256 differs); approve the new file first"]);
  } else {
    bytes = readFileSync(o.inputPath!);
    const hash = sha256Hex(bytes);
    approval = approvalForFile(approvals, mapping.state, hash);
    if (!approval) throw new InputRefused([`this file (sha256 ${hash}) is not approved for ${mapping.state}`]);
    if (!approval.retrieved) throw new InputRefused([`approval ${approval.id}: retrieved (the day the file was obtained) is required for a supplied file`]);
    retrieved = approval.retrieved;
  }

  const fixture = approval.fixture === true;
  if (fixture && [root, ROOT].some((r) => within(outDir, resolve(r, "data")))) throw new InputRefused(["a sample approval cannot write under data/"]);
  if (!fixture && !loadLicenceKeys(root).includes(approval.licenceKey)) throw new InputRefused([`licence key '${approval.licenceKey}' is not in data/reference/licences.json; register it with its evidence first`]);

  const dir = mkdtempSync(join(tmpdir(), "pp-panchayat-"));
  let units;
  try {
    const copy = join(dir, "input");
    writeFileSync(copy, bytes); // the parsed bytes are exactly the approved bytes
    const table = await readInput(copy, mapping);
    const mapped = mapRows(table.rows, table.headers, mapping);
    if (mapped.problems.length) throw new InputRefused(mapped.problems.slice(0, 20));
    units = mapped.units;
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const target = join(outDir, `units-${mapping.state}.json`);
  const existing = existsSync(target) ? (JSON.parse(readFileSync(target, "utf8")) as PanchayatFile) : null;
  const e = mapping.election;
  const election: PanchayatElection = {
    id: e.id, level: e.level, year: e.year, period: e.period, ...(e.scope ? { scope: e.scope } : {}), ...(e.phases ? { phases: e.phases } : {}), ...(e.caveats ? { caveats: e.caveats } : {}), units,
  };
  const file = mergeElection(existing, mapping.state, election, sourceFrom(approval, retrieved), fixture);
  const problems = validatePanchayatFile(file, mapping.state);
  if (problems.length) throw new InputRefused(problems.slice(0, 20));

  if (o.dryRun) return { written: null, file, rows: units.length, approval: approval.id, catalogued: false };
  writeJson(target, file);
  const catalogued = !fixture && outDir === reference;
  if (catalogued) {
    const gen = resolve(root, "data/generated");
    writeManifest(gen, root);
    writeFileSync(resolve(root, "docs/ATTRIBUTION.md"), renderAttribution(root, gen));
  }
  return { written: target, file, rows: units.length, approval: approval.id, catalogued };
}
