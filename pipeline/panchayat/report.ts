/** S-213: how well the loaded unit rows join to the Local Government Directory. Every unit that is not matched is listed; none is guessed. */
import { validatePanchayatFile } from "../../src/lib/panchayat";
import type { PanchayatFile } from "../../src/lib/panchayat";
import { buildDirectory, joinUnits, norm } from "../../src/lib/panchayatUnits";
import type { JoinedUnit, LgdFile } from "../../src/lib/panchayatUnits";
import type { StateCode } from "../../src/lib/states";
import { InputRefused } from "./input";

export interface UnitRef { name: string; district: string; mandal: string | null; lgdCode: string | null }
export interface ConflictRef extends UnitRef { reason: string }
export interface ElectionReport {
  id: string; year: number; total: number; byCode: number; byName: number; codeNoMandal: number; matched: number;
  /** matched / total in per cent, one decimal place */
  ratePct: number;
  unmatched: UnitRef[]; conflicts: ConflictRef[];
}
export interface MatchReport {
  state: StateCode; fixture: boolean; elections: ElectionReport[];
  /** Elections of levels that are not matched to places (MPTC, ZPTC). */
  notMatchedLevels: string[];
  directory: { gramPanchayats: number; withoutMandal: number };
}

const ref = (u: JoinedUnit): UnitRef => ({ name: u.name, district: u.district, mandal: u.mandal ?? null, lgdCode: u.lgdCode ?? null });

export function matchReport(raw: unknown, state: StateCode, lgd: LgdFile): MatchReport {
  const problems = validatePanchayatFile(raw, state);
  if (problems.length) throw new InputRefused(problems.slice(0, 20));
  const file = raw as PanchayatFile;
  const dir = buildDirectory(lgd);
  const reason = (u: JoinedUnit): string => {
    const g = u.lgdCode ? dir.byLgd.get(String(u.lgdCode)) : undefined;
    if (g && !g.district && norm(g.name) !== norm(u.name)) return `code ${u.lgdCode} is '${g.name}' in the directory, which gives no district to check against, and the name differs`;
    if (g && g.district && (norm(g.district) !== norm(u.district) || (!!u.mandal && norm(g.mandal) !== norm(u.mandal)))) return `code ${u.lgdCode} is '${g.name}' in ${g.district}, ${g.mandal}`;
    return "another row of this election claims the same panchayat";
  };
  const elections = file.elections.filter((e) => e.level === "gp" && e.units?.length).sort((a, b) => a.year - b.year).map((e): ElectionReport => {
    const { units, stats } = joinUnits(e.units!, "gp", dir, e.id);
    const matched = stats.byCode + stats.byName;
    return {
      id: e.id, year: e.year, total: stats.total, byCode: stats.byCode, byName: stats.byName, codeNoMandal: stats.codeNoMandal, matched,
      ratePct: Math.round((matched / stats.total) * 1000) / 10,
      unmatched: units.filter((u) => u.match === "none").map(ref),
      conflicts: units.filter((u) => u.match === "conflict").map((u) => ({ ...ref(u), reason: reason(u) })),
    };
  });
  const all = [...dir.byLgd.values()];
  return {
    state, fixture: file.fixture === true, elections,
    notMatchedLevels: [...new Set(file.elections.filter((e) => e.level !== "gp" && e.units?.length).map((e) => e.level))].sort(),
    directory: { gramPanchayats: all.length, withoutMandal: all.filter((g) => !g.district).length },
  };
}

/** One line per gram panchayat election: what an import or dry run shows before anyone reads the full report. */
export function matchSummary(r: MatchReport): string[] {
  return r.elections.map((e) => `${e.id}: ${e.matched} of ${e.total} gram panchayats matched to the directory (${e.ratePct}%), ${e.unmatched.length} unmatched, ${e.conflicts.length} in conflict${r.fixture ? " (SAMPLE DATA)" : ""}`);
}

export function formatReport(r: MatchReport): string {
  const L = [`Panchayat place matching, ${r.state}${r.fixture ? " (SAMPLE DATA: this says nothing about real files)" : ""}`,
    `Directory: ${r.directory.gramPanchayats} gram panchayats, ${r.directory.withoutMandal} of them with no mandal (matchable by code and name only).`];
  const place = (u: UnitRef) => `${u.name} (${u.district}${u.mandal ? `, ${u.mandal}` : ""}${u.lgdCode ? `, code ${u.lgdCode}` : ""})`;
  for (const e of r.elections) {
    L.push("", `${e.id} (${e.year}): ${e.matched} of ${e.total} matched, ${e.ratePct}% (${e.byCode} by code, of which ${e.codeNoMandal} without a mandal; ${e.byName} by name); ${e.unmatched.length} unmatched, ${e.conflicts.length} in conflict.`);
    for (const u of e.unmatched) L.push(`  unmatched: ${place(u)}`);
    for (const u of e.conflicts) L.push(`  conflict: ${place(u)}: ${u.reason}`);
  }
  if (!r.elections.length) L.push("", "No gram panchayat election with unit rows in this file.");
  if (r.notMatchedLevels.length) L.push("", `Not matched to places: ${r.notMatchedLevels.join(", ")} (only gram panchayats are matched).`);
  return L.join("\n") + "\n";
}
