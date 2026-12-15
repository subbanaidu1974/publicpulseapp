/**
 * Command: number-intelligence TRIAL RUNNER (S-173). Looks up a list of CONSENTED test numbers with the generic adapter and writes a report of
 * COUNTS ONLY: no number, no per-number row, no carrier or circle value per number. RUN BY THE OWNER against a real vendor; an agent runs it only
 * against the local simulator (which makes the report SIMULATED).
 *
 *   npx tsx server/civic/providers/tools/intelTrial.ts --url <endpoint> --mapping-file <file> --numbers-file <file outside the repository> \
 *       [--consent-record <file outside the repository>] [--api-key-env CIVIC_NUMINTEL_API_KEY] [--report <file>]
 *
 * Rules, all enforced here:
 *  - the numbers file is read from a path OUTSIDE the repository (one E.164 number per line; # comments allowed); it is never copied or echoed;
 *  - a REAL endpoint (anything that is not localhost, 127.0.0.1, ::1, *.localhost or *.test) is refused unless --consent-record names an existing
 *    file outside the repository (the record that the owners of the test numbers agreed). Only a short fingerprint of the file is put in the report, never its content;
 *  - a real endpoint also needs a mapping file whose `confirmedAgainstVendorDocs` is true (a person checked it);
 *  - the API key is read from the environment variable named by --api-key-env, never from an argument, and never printed;
 *  - a report for a local endpoint is headed SIMULATED and its file name must contain SIMULATED.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadIntelMappingFile } from "../intelMappingFile";
import { GenericHttpNumberIntel } from "../numberintelHttp";
import { setProviderLogger } from "../util";

export const MAX_TRIAL_NUMBERS = 200;
const E164 = /^\+[1-9]\d{7,14}$/;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|::1|.+\.localhost|.+\.test)$/i;

export function isRealEndpoint(url: string): boolean {
  try { return !LOCAL_HOST.test(new URL(url).hostname); } catch { return true; } // an unreadable URL is treated as real
}
const insideRepo = (file: string): boolean => { const rel = path.relative(path.resolve("."), path.resolve(file)); return !rel.startsWith("..") && !path.isAbsolute(rel); };

export interface TrialCounts {
  total: number; answered: number; unknownOrFailed: number;
  lineType: Record<string, number>; risk: Record<string, number>; recycled: number; portedRecently: number; trustReduced: number;
}
export interface TrialRun {
  argv: string[]; env: NodeJS.ProcessEnv; out?: (s: string) => void;
  /** For tests: replace the network. */
  fetchImpl?: ConstructorParameters<typeof GenericHttpNumberIntel>[0]["fetchImpl"];
}
export interface TrialResult { exitCode: 0 | 1 | 2; refusal?: string; counts?: TrialCounts; report?: string }

export async function runIntelTrial(r: TrialRun): Promise<TrialResult> {
  const out = r.out ?? ((s: string) => console.log(s));
  const refuse = (why: string): TrialResult => { out(`Refused, nothing looked up: ${why}`); return { exitCode: 2, refusal: why }; };
  const a: Record<string, string> = {};
  for (let i = 0; i < r.argv.length; i++) {
    const k = r.argv[i];
    if (!["--url", "--mapping-file", "--numbers-file", "--consent-record", "--api-key-env", "--report"].includes(k)) return refuse(`unknown option ${k.startsWith("-") ? k : "(an argument)"}`);
    a[k] = r.argv[++i] ?? "";
  }
  if (!a["--url"]) return refuse("--url is missing");
  if (!a["--mapping-file"]) return refuse("--mapping-file is missing");
  if (!a["--numbers-file"]) return refuse("--numbers-file is missing");
  const real = isRealEndpoint(a["--url"]);
  if (real) {
    if (!a["--consent-record"]) return refuse("this is a real endpoint and no consent record is named (--consent-record <file>)");
    if (insideRepo(a["--consent-record"])) return refuse("the consent record must be kept outside the repository");
    let st: fs.Stats;
    try { st = fs.statSync(a["--consent-record"]); } catch { return refuse("the consent record named does not exist"); }
    if (!st.isFile() || st.size === 0) return refuse("the consent record named is empty or not a file");
  }
  if (insideRepo(a["--numbers-file"])) return refuse("the numbers file must be kept outside the repository");
  let loaded;
  try { loaded = loadIntelMappingFile(a["--mapping-file"]); } catch (e) { return refuse(e instanceof Error ? e.message : "the mapping file is not valid"); }
  if (real && !loaded.confirmed) return refuse("the mapping file is not marked confirmedAgainstVendorDocs: a person must check it against the vendor's documentation first");
  const keyEnv = a["--api-key-env"] || "CIVIC_NUMINTEL_API_KEY";
  const apiKey = r.env[keyEnv] ?? "";
  if (!apiKey) return refuse(`the API key variable ${keyEnv} is not set`);
  let numbers: string[];
  try { numbers = fs.readFileSync(a["--numbers-file"], "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")); } catch { return refuse("the numbers file could not be read"); }
  if (numbers.length === 0) return refuse("the numbers file has no numbers");
  if (numbers.length > MAX_TRIAL_NUMBERS) return refuse(`more than ${MAX_TRIAL_NUMBERS} numbers`);
  if (numbers.some((n) => !E164.test(n))) return refuse("a line in the numbers file is not an E.164 number");
  const unique = [...new Set(numbers)];
  let file = a["--report"];
  if (file && !real && !/SIMULATED/.test(path.basename(file))) return refuse("a report from a local endpoint must have SIMULATED in its file name");
  setProviderLogger(() => undefined);
  const intel = new GenericHttpNumberIntel({ url: a["--url"], apiKey, mapping: loaded.mapping, timeoutMs: 8000, cacheTtlMs: 0, fetchImpl: r.fetchImpl });
  const c: TrialCounts = { total: unique.length, answered: 0, unknownOrFailed: 0, lineType: {}, risk: {}, recycled: 0, portedRecently: 0, trustReduced: 0 };
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  try {
    for (const n of unique) {
      const rep = await intel.lookup(n);
      if (rep.source === "unknown") { c.unknownOrFailed++; continue; }
      c.answered++; bump(c.lineType, rep.lineType); bump(c.risk, rep.risk);
      if (rep.recycled) c.recycled++; if (rep.portedRecently) c.portedRecently++; if (rep.trust === "reduced") c.trustReduced++;
    }
  } finally { setProviderLogger(null); }
  const fp = a["--consent-record"] ? crypto.createHash("sha256").update(fs.readFileSync(a["--consent-record"])).digest("hex").slice(0, 12) : null;
  const list = (m: Record<string, number>) => Object.keys(m).sort().map((k) => `  - ${k}: ${m[k]}`).join("\n") || "  - (none)";
  const report = [
    real ? "# Number-intelligence trial report (counts only)" : "# SIMULATED number-intelligence trial report (counts only)", "",
    ...(real ? [] : ["**SIMULATED.** Run against a local simulator with invented numbers. It says nothing about any real vendor."]),
    `- Run at: ${new Date().toISOString()}`, `- Endpoint kind: ${real ? "real" : "local simulator"}`,
    `- Mapping file: ${loaded.label || "(no label)"}; confirmed against vendor documents: ${loaded.confirmed ? "yes (as marked by the person who checked it)" : "no"}`,
    `- Consent record: ${fp ? `named, fingerprint ${fp}` : "none needed for a local simulator"}`, "",
    `Numbers looked up: ${c.total}`, `Answered by the vendor: ${c.answered}`, `Unknown or failed lookups: ${c.unknownOrFailed}`, "",
    "Line types:", list(c.lineType), "Risk classes:", list(c.risk), "",
    `Recycled: ${c.recycled}`, `Ported recently: ${c.portedRecently}`, `Answers with reduced trust: ${c.trustReduced}`, "",
    "No number, carrier or circle value per number is recorded here.", "",
  ].join("\n");
  if (file) { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, report); out(`report written to ${file}`); } else out(report);
  return { exitCode: 0, counts: c, report };
}

if (process.argv[1] && /intelTrial\.[cm]?[jt]s$/.test(process.argv[1].replace(/\\/g, "/"))) {
  runIntelTrial({ argv: process.argv.slice(2), env: process.env }).then((r) => { process.exitCode = r.exitCode; });
}
