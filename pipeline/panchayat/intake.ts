/**
 * S-204 intake: a file the owner saves in data/panchayat-intake/ is imported with one command, and only if the owner has approved that exact file.
 * The owner copies approval.template.json to approval.json, fills it in (nothing here fills anything in) and puts the file's SHA-256 in it.
 * The command checks the saved file against that approval, files the approval in data/reference/panchayat/approved-sources.json, and hands over to the
 * S-212 import (pipeline/panchayat/run.ts), which makes every further check (licence key, voter-level fields, unexplained values).
 * A file with no approval, or whose approval names a different hash, is refused before anything is read into the dataset.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { ROOT } from "../io";
import { loadApprovals, sha256Hex, validateApproval } from "./approvals";
import type { Approval } from "./approvals";
import { InputRefused } from "./input";
import { runPanchayatPipeline } from "./run";
import type { RunResult } from "./run";

export const INTAKE_DIR = "data/panchayat-intake";
export type IntakeApproval = Partial<Approval> & { file?: string };

export interface IntakeOptions {
  /** A file name inside the intake folder (a path is reduced to its name: nothing outside the folder is imported). */
  file: string;
  mappingPath: string;
  root?: string;
  /** Where the units file is written; default is the data folder of the repository root. */
  outDir?: string;
  today?: string;
  dryRun?: boolean;
}

/** Read the owner's approval file; a missing or blank file is the same as no approval. */
export function readIntakeApprovals(root: string): IntakeApproval[] {
  const p = join(root, INTAKE_DIR, "approval.json");
  if (!existsSync(p)) return [];
  let raw: { schema?: number; approvals?: IntakeApproval[] };
  try { raw = JSON.parse(readFileSync(p, "utf8")); } catch { throw new InputRefused([`${INTAKE_DIR}/approval.json is not valid JSON`]); }
  if (raw.schema !== 1 || !Array.isArray(raw.approvals)) throw new InputRefused([`${INTAKE_DIR}/approval.json: expected { "schema": 1, "approvals": [] }`]);
  return raw.approvals;
}

export const hashOf = (root: string, file: string): string => sha256Hex(readFileSync(join(root, INTAKE_DIR, basename(file))));

export async function runIntake(o: IntakeOptions): Promise<RunResult> {
  const root = o.root ?? ROOT;
  const name = basename(o.file);
  const path = join(root, INTAKE_DIR, name);
  if (!existsSync(path)) throw new InputRefused([`${INTAKE_DIR}/${name} does not exist; save the file there first`]);
  const hash = sha256Hex(readFileSync(path));

  const entries = readIntakeApprovals(root);
  const exact = entries.find((a) => a.sha256 === hash);
  if (!exact) {
    const named = entries.find((a) => a.file === name && a.sha256);
    if (named) throw new InputRefused([`the approval for ${name} names a different file hash (approved ${named.sha256}, this file is ${hash}); the owner must approve this file, or save the approved one`]);
    throw new InputRefused([`${name} has no approval (sha256 ${hash}); copy ${INTAKE_DIR}/approval.template.json to approval.json, fill it in and put this hash in it`]);
  }
  const { file: _file, ...entry } = exact; void _file;
  if (exact.file !== undefined && exact.file !== name) throw new InputRefused([`the approval with this hash is for a file named ${exact.file}, not ${name}`]);
  const problems = validateApproval(entry);
  if (problems.length) throw new InputRefused(problems);
  const approval = entry as Approval;

  const committed = join(root, "data/reference/panchayat/approved-sources.json");
  if (o.dryRun) {
    // A dry run files nothing: the owner's approval file is used as the list for this run only.
    const scratch = join(root, INTAKE_DIR, ".dry-run-approvals.json");
    writeFileSync(scratch, JSON.stringify({ schema: 1, approvals: [approval] }));
    try { return await runPanchayatPipeline({ mappingPath: o.mappingPath, inputPath: path, root, approvalsPath: scratch, outDir: o.outDir, today: o.today, dryRun: true }); }
    finally { rmSync(scratch, { force: true }); }
  }
  const list = loadApprovals(committed);
  if (!list.some((a) => a.sha256 === hash && a.state === approval.state)) {
    writeFileSync(committed, JSON.stringify({ schema: 1, approvals: [...list, approval] }, null, 2) + "\n");
  }
  return runPanchayatPipeline({ mappingPath: o.mappingPath, inputPath: path, root, approvalsPath: resolve(committed), outDir: o.outDir, today: o.today });
}
