/**
 * S-209: place each unit of the 2013 round (undivided Andhra Pradesh) in today's Andhra Pradesh or Telangana.
 * Built only from directory data already in the repository: the Local Government Directory files (data/generated/geo/lgd-AP.json and lgd-TG.json)
 * and the district crosswalk (data/generated/geo/district-crosswalk.json). A unit is placed only with a stated derivation; anything the data
 * cannot settle is listed as unresolved with the reason. Nothing is guessed, and no unit is placed by its district alone, because a district of the
 * undivided state was itself split between the two states.
 */
import { norm } from "./panchayatUnits";
import type { LgdFile } from "./panchayatUnits";

export type CurrentState = "AP" | "TG";
/** The part of an LGD file used here (a superset of LgdFile). */
export type UndividedLgd = Pick<LgdFile, "districts" | "mandals" | "gps">;
/** The part of district-crosswalk.json used here: how each pre-2014 district maps to current districts of one state. */
export interface CrosswalkPairs { AP: { old: string; currentLgd: string }[]; TG: { old: string; currentLgd: string }[] }

export interface UndividedUnit { name: string; district: string; mandal?: string; lgdCode?: string }

export type Basis = "lgd-code" | "lgd-mandal" | "lgd-mandal+district";
export type Reason = "code_name_mismatch" | "code_and_mandal_disagree" | "no_mandal_given" | "mandal_not_in_directory" | "mandal_in_both_states_district_unclear";
export const REASONS: Reason[] = ["code_name_mismatch", "code_and_mandal_disagree", "no_mandal_given", "mandal_not_in_directory", "mandal_in_both_states_district_unclear"];
export const BASES: Basis[] = ["lgd-code", "lgd-mandal", "lgd-mandal+district"];

export interface Placement {
  unit: UndividedUnit;
  /** Null when unresolved. */
  state: CurrentState | null;
  /** Set exactly when `state` is set: how the state was derived. */
  basis: Basis | null;
  /** The directory fact the placement rests on (for example the directory code or mandal found), set exactly when `state` is set. */
  evidence: string | null;
  /** Set exactly when `state` is null. */
  reason: Reason | null;
}
export interface UndividedTable {
  placements: Placement[];
  counts: { total: number; AP: number; TG: number; unresolved: number; byReason: Record<Reason, number>; byBasis: Record<Basis, number> };
}

interface Index {
  gpState: Map<string, Set<CurrentState>>;
  gpName: Map<string, Map<CurrentState, string>>;
  mandalStates: Map<string, Map<CurrentState, string[]>>; // norm(mandal) -> state -> current district LGD codes of mandals with that name
}

function index(lgd: Record<CurrentState, UndividedLgd>): Index {
  const gpState: Index["gpState"] = new Map(); const gpName: Index["gpName"] = new Map(); const mandalStates: Index["mandalStates"] = new Map();
  for (const st of ["AP", "TG"] as const) {
    for (const g of lgd[st].gps) {
      const code = String(g[0]);
      (gpState.get(code) ?? gpState.set(code, new Set()).get(code)!).add(st);
      (gpName.get(code) ?? gpName.set(code, new Map()).get(code)!).set(st, String(g[1]));
    }
    for (const m of lgd[st].mandals) {
      const k = norm(String(m[1]));
      const per = mandalStates.get(k) ?? mandalStates.set(k, new Map()).get(k)!;
      (per.get(st) ?? per.set(st, []).get(st)!).push(String(m[2]));
    }
  }
  return { gpState, gpName, mandalStates };
}

export function placeUndividedUnits(units: UndividedUnit[], lgd: Record<CurrentState, UndividedLgd>, pairs: CrosswalkPairs): UndividedTable {
  const ix = index(lgd);
  const placed = (unit: UndividedUnit, state: CurrentState, basis: Basis, evidence: string): Placement => ({ unit, state, basis, evidence, reason: null });
  const open = (unit: UndividedUnit, reason: Reason): Placement => ({ unit, state: null, basis: null, evidence: null, reason });

  const placements = units.map((u): Placement => {
    // The state the mandal points to, if the data settles it.
    let byMandal: { state: CurrentState; basis: Basis; evidence: string } | { reason: Reason };
    if (!u.mandal || !norm(u.mandal)) byMandal = { reason: "no_mandal_given" };
    else {
      const per = ix.mandalStates.get(norm(u.mandal));
      const states = per ? [...per.keys()] : [];
      if (states.length === 0) byMandal = { reason: "mandal_not_in_directory" };
      else if (states.length === 1) byMandal = { state: states[0], basis: "lgd-mandal", evidence: `mandal ${u.mandal} is listed in the ${states[0]} directory only` };
      else {
        // Same mandal name in both states: the district of the undivided state must lead to a current district that holds a mandal of that name.
        const ok = states.filter((st) => pairs[st].some((p) => norm(p.old) === norm(u.district) && per!.get(st)!.includes(p.currentLgd)));
        byMandal = ok.length === 1
          ? { state: ok[0], basis: "lgd-mandal+district", evidence: `mandal ${u.mandal} is in both directories; district ${u.district} leads to a current ${ok[0]} district that holds it` }
          : { reason: "mandal_in_both_states_district_unclear" };
      }
    }

    if (u.lgdCode) {
      const code = String(u.lgdCode);
      const sts = ix.gpState.get(code);
      if (sts && sts.size === 1) {
        const st = [...sts][0];
        if (norm(ix.gpName.get(code)!.get(st)!) !== norm(u.name)) return open(u, "code_name_mismatch");
        if ("state" in byMandal && byMandal.state !== st) return open(u, "code_and_mandal_disagree");
        return placed(u, st, "lgd-code", `directory code ${code} is a ${st} gram panchayat named ${ix.gpName.get(code)!.get(st)}`);
      }
      // A code the directory does not hold (or holds in both states) settles nothing: fall back to the mandal.
    }
    return "state" in byMandal ? placed(u, byMandal.state, byMandal.basis, byMandal.evidence) : open(u, byMandal.reason);
  });

  const counts: UndividedTable["counts"] = {
    total: units.length, AP: 0, TG: 0, unresolved: 0,
    byReason: Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>,
    byBasis: Object.fromEntries(BASES.map((b) => [b, 0])) as Record<Basis, number>,
  };
  for (const p of placements) {
    if (p.state) { counts[p.state]++; counts.byBasis[p.basis!]++; } else { counts.unresolved++; counts.byReason[p.reason!]++; }
  }
  return { placements, counts };
}

/** A unit of the 2014 mandal parishad (MPTC) or zilla parishad (ZPTC) round. The level says which; a code of a gram panchayat means nothing for these. */
export interface ParishadUnit extends UndividedUnit { level: "mptc" | "zptc" }

/**
 * S-211: the same table for the 2014 MPTC and ZPTC round, by the same rules as the 2013 gram panchayat round (placeUndividedUnits).
 * The one difference: a directory code is never used, because the directory lists gram panchayats and an MPTC or ZPTC is not one. A unit is placed by its
 * mandal (and, where the name is in both states, its district) or listed as unresolved.
 */
export function placeParishadUnits(units: ParishadUnit[], lgd: Record<CurrentState, UndividedLgd>, pairs: CrosswalkPairs): UndividedTable {
  return placeUndividedUnits(units.map(({ name, district, mandal }) => ({ name, district, ...(mandal ? { mandal } : {}) })), lgd, pairs);
}
