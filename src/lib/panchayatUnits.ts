/**
 * Panchayat unit-level logic (S-213 place matching, S-214 browsing roll-ups, S-215 trends, S-216 party counts). Pure functions over unit rows and the
 * LGD directory. Nothing here invents a match: a unit is matched by its LGD code, or by district + mandal + name when that is unique, or, inside one
 * known mandal only, by the same name under a fixed list of romanisation variants (spellingKey) when that is unique on both sides. It is otherwise
 * reported as unmatched or in conflict. Roll-ups never rank places, and party counts are listed by party name.
 */
import { RESERVATION_CATEGORIES } from "./panchayat";
import type { PanchayatElection, PanchayatSource, PanchayatUnit, ReservationCategory } from "./panchayat";

/** The parts of data/generated/geo/lgd-<ST>.json used here: [lgd, name, ...] rows. */
export interface LgdFile {
  districts: (string | number)[][];            // [lgd, name, ...]
  mandals: (string | number)[][];              // [lgd, name, districtLgd, ...]
  gps: (string | number)[][];                  // [lgd, name, nameTe, mandalLgd]
  villages?: (string | number)[][];            // [lgd, name, nameTe, mandalLgd, ...], used to pair mandal spellings
}
export type MatchKind = "code" | "name" | "conflict" | "none";
export interface JoinedUnit extends PanchayatUnit {
  id: string; nameTe: string | null; matchedLgd: string | null; match: MatchKind; lgdDistrict: string | null; lgdMandal: string | null;
}
/** `codeNoMandal` is the part of `byCode` for panchayats the directory lists without a mandal: matched on code and name, with no district to check. */
export interface JoinStats { total: number; byCode: number; byName: number; /** The part of `byName` that needed spellingKey. */ byNameSpelling: number; conflicts: number; unmatched: number; unmatchedNames: string[]; codeNoMandal: number }

/** Lower-case letters and digits only, with a leading list number ("10)") and the words "gram", "panchayat" and "gp" dropped, so "Tamsi (GP)" and "Tamsi Gram Panchayat" meet. */
export const norm = (s: string | null | undefined): string =>
  (s ?? "").replace(/^\s*\d+\s*\)/, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").replace(/\b(gram|panchayat|gp|mandal)\b/g, " ").replace(/\s+/g, "");

/**
 * norm() with the usual ways of writing one Telugu sound in English made equal: ee/i, oo/u, aa/a, w/v, an h after t d b k g p j or s, and doubled
 * letters. Nothing else: a different vowel or a missing letter still differs.
 */
export const spellingKey = (s: string | null | undefined): string =>
  norm(s).replace(/ee/g, "i").replace(/oo/g, "u").replace(/chh/g, "ch").replace(/([tdbkgpjs])h/g, "$1").replace(/w/g, "v").replace(/([a-z])\1+/g, "$1");

export interface Directory {
  /** `mandal` and `district` are empty for a gram panchayat the directory lists without a mandal. */
  byLgd: Map<string, { name: string; nameTe: string; mandal: string; district: string }>;
  byName: Map<string, string[]>;   // district|mandal|name -> lgd codes
  byNameNoMandal: Map<string, string[]>; // district|name -> lgd codes
  bySpelling: Map<string, string[]>; // district|mandal|spellingKey(name) -> lgd codes
  places?: Map<string, { district: string; mandal: string }>; // source district|mandal -> directory spelling (panchayatCrosswalk.ts)
}

export function buildDirectory(lgd: LgdFile, pairs: { district: string; mandal: string; lgdDistrict: string; lgdMandal: string }[] = []): Directory {
  const dist = new Map(lgd.districts.map((d) => [String(d[0]), String(d[1])]));
  const mand = new Map(lgd.mandals.map((m) => [String(m[0]), { name: String(m[1]), district: dist.get(String(m[2])) ?? "" }]));
  const byLgd: Directory["byLgd"] = new Map(); const byName: Directory["byName"] = new Map(); const byNameNoMandal: Directory["byNameNoMandal"] = new Map();
  const bySpelling: Directory["bySpelling"] = new Map();
  const push = (m: Map<string, string[]>, k: string, v: string) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  for (const g of lgd.gps) {
    const code = String(g[0]); const m = mand.get(String(g[3]));
    // No derived mandal: findable by code only, because there is no district to match a name within.
    if (!m) { byLgd.set(code, { name: String(g[1]), nameTe: String(g[2] ?? ""), mandal: "", district: "" }); continue; }
    byLgd.set(code, { name: String(g[1]), nameTe: String(g[2] ?? ""), mandal: m.name, district: m.district });
    push(byName, `${norm(m.district)}|${norm(m.name)}|${norm(String(g[1]))}`, code);
    push(byNameNoMandal, `${norm(m.district)}|${norm(String(g[1]))}`, code);
    push(bySpelling, `${norm(m.district)}|${norm(m.name)}|${spellingKey(String(g[1]))}`, code);
  }
  const places = new Map(pairs.map((p) => [`${norm(p.district)}|${norm(p.mandal)}`, { district: p.lgdDistrict, mandal: p.lgdMandal }]));
  return { byLgd, byName, byNameNoMandal, bySpelling, places };
}

/** Match units to LGD gram panchayats. Only gram panchayat elections are matched; other levels pass through unmatched. */
export function joinUnits(units: PanchayatUnit[], level: PanchayatElection["level"], dir: Directory | null, electionId = ""): { units: JoinedUnit[]; stats: JoinStats } {
  const stats: JoinStats = { total: units.length, byCode: 0, byName: 0, byNameSpelling: 0, conflicts: 0, unmatched: 0, unmatchedNames: [], codeNoMandal: 0 };
  const waiting = new Map<number, string>(); // row index -> spelling key, for rows with a known mandal and no exact name
  const out = units.map((u, i): JoinedUnit => {
    const base: JoinedUnit = { ...u, mandal: u.mandal, id: `${electionId}:${i}:${u.lgdCode ?? ""}`, nameTe: null, matchedLgd: null, match: "none", lgdDistrict: null, lgdMandal: null };
    if (level !== "gp" || !dir) return base;
    if (u.lgdCode) {
      const g = dir.byLgd.get(String(u.lgdCode));
      if (g && !g.district) {
        // The code is checked against the name, because the directory gives no district or mandal to check it against.
        if (norm(g.name) !== norm(u.name)) { stats.conflicts++; return { ...base, match: "conflict" }; }
        stats.byCode++; stats.codeNoMandal++;
        return { ...base, match: "code", matchedLgd: String(u.lgdCode), nameTe: g.nameTe || null };
      }
      if (g) {
        const sameDistrict = norm(g.district) === norm(u.district);
        const sameMandal = !u.mandal || norm(g.mandal) === norm(u.mandal);
        if (!sameDistrict || !sameMandal) { stats.conflicts++; return { ...base, match: "conflict", lgdDistrict: g.district, lgdMandal: g.mandal }; }
        stats.byCode++;
        return { ...base, match: "code", matchedLgd: String(u.lgdCode), nameTe: g.nameTe || null, lgdDistrict: g.district, lgdMandal: g.mandal };
      }
    }
    const at = u.mandal ? dir.places?.get(`${norm(u.district)}|${norm(u.mandal)}`) ?? { district: u.district, mandal: u.mandal } : null;
    const hits = at ? dir.byName.get(`${norm(at.district)}|${norm(at.mandal)}|${norm(u.name)}`) : dir.byNameNoMandal.get(`${norm(u.district)}|${norm(u.name)}`);
    if (hits && hits.length === 1) {
      const g = dir.byLgd.get(hits[0])!;
      stats.byName++;
      return { ...base, match: "name", matchedLgd: hits[0], nameTe: g.nameTe || null, lgdDistrict: g.district, lgdMandal: g.mandal };
    }
    if (at && !hits) waiting.set(i, `${norm(at.district)}|${norm(at.mandal)}|${spellingKey(u.name)}`);
    return base;
  });
  // Second pass, after every exact match is known: a spelling variant never takes a panchayat that an exact row holds.
  if (dir && level === "gp") {
    const taken = new Set(out.map((u) => u.matchedLgd));
    const sharing = new Map<string, number>();
    for (const k of waiting.values()) sharing.set(k, (sharing.get(k) ?? 0) + 1);
    for (const [i, k] of waiting) {
      const hits = dir.bySpelling.get(k);
      if (sharing.get(k) !== 1 || hits?.length !== 1 || taken.has(hits[0])) continue;
      const g = dir.byLgd.get(hits[0])!;
      stats.byName++; stats.byNameSpelling++;
      Object.assign(out[i], { match: "name", matchedLgd: hits[0], nameTe: g.nameTe || null, lgdDistrict: g.district, lgdMandal: g.mandal });
    }
    for (const u of out) {
      if (u.match !== "none") continue;
      stats.unmatched++;
      if (stats.unmatchedNames.length < 10) stats.unmatchedNames.push(`${u.name} (${u.district}${u.mandal ? `, ${u.mandal}` : ""})`);
    }
  }
  // Two rows of one election claiming the same panchayat: neither is believed.
  const claims = new Map<string, number>();
  for (const u of out) if (u.matchedLgd) claims.set(u.matchedLgd, (claims.get(u.matchedLgd) ?? 0) + 1);
  for (const u of out) {
    if (!u.matchedLgd || claims.get(u.matchedLgd)! < 2) continue;
    if (u.match === "name") stats.byName--;
    else { stats.byCode--; if (!u.lgdDistrict) stats.codeNoMandal--; }
    stats.conflicts++;
    u.match = "conflict"; u.matchedLgd = null; u.nameTe = null;
  }
  return { units: out, stats };
}

const pct = (n: number, of: number) => Math.round((n / of) * 1000) / 10;
const meanTurnout = (us: PanchayatUnit[]): number | null => {
  const t = us.filter((u) => u.turnoutPct != null);
  return t.length ? Math.round((t.reduce((n, u) => n + (u.turnoutPct as number), 0) / t.length) * 100) / 100 : null;
};

export interface Group { key: string; name: string; units: number; posts: number; unopposed: number | null; unopposedPct: number | null; meanTurnoutPct: number | null; unmatched: number }

/** Uncontested figures over the units whose source says either way. Null, never 0, when it says nothing for any of them. */
function unopposedFigures(us: PanchayatUnit[]): { unopposed: number | null; unopposedPct: number | null } {
  const stated = us.filter((u) => typeof u.unopposed === "boolean");
  if (!stated.length) return { unopposed: null, unopposedPct: null };
  const n = stated.filter((u) => u.unopposed).length;
  return { unopposed: n, unopposedPct: pct(n, stated.length) };
}

/** Roll units up by district or by mandal. Orders by name, never by a result. */
export function rollup(units: JoinedUnit[], by: "district" | "mandal"): Group[] {
  const m = new Map<string, JoinedUnit[]>();
  for (const u of units) {
    const k = by === "district" ? u.district : (u.mandal ?? "-");
    const a = m.get(k); if (a) a.push(u); else m.set(k, [u]);
  }
  return [...m.entries()].map(([key, us]) => {
    return {
      key, name: key, units: us.length, posts: us.reduce((n, u) => n + u.posts, 0), ...unopposedFigures(us),
      meanTurnoutPct: meanTurnout(us), unmatched: us.filter((u) => u.match === "none" || u.match === "conflict").length,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export type ReservationKey = ReservationCategory | "none";
/** Units of one reservation category in one cycle. `none` holds the units for which the source states no category. */
export interface ReservationRow { category: ReservationKey; units: number; posts: number; unopposed: number | null; unopposedPct: number | null; meanTurnoutPct: number | null }
export interface WomenCount { reserved: number; notReserved: number; notStated: number }

/** Reservation as the source states it (S-215). Fixed category order; a category no unit has is left out. */
export function reservationRows(units: PanchayatUnit[]): ReservationRow[] {
  return ([...RESERVATION_CATEGORIES, "none"] as const).flatMap((category) => {
    const us = units.filter((u) => (u.reservation?.category ?? "none") === category);
    if (!us.length) return [];
    return [{ category, units: us.length, posts: us.reduce((n, u) => n + u.posts, 0), ...unopposedFigures(us), meanTurnoutPct: meanTurnout(us) }];
  });
}
export const womenCount = (units: PanchayatUnit[]): WomenCount => ({
  reserved: units.filter((u) => u.reservation?.women === true).length,
  notReserved: units.filter((u) => u.reservation?.women === false).length,
  notStated: units.filter((u) => u.reservation?.women === undefined).length,
});

export interface UnitTally {
  /** `backed`: gram panchayats, only where the source states which party backs the winner. `party`: MPTC and ZPTC winners' party as published. */
  basis: "backed" | "party";
  rows: { party: string; units: number }[];
  /** Units for which the source states no party. Nothing is inferred for them. */
  notStated: number;
  units: number;
}

/** Count units by the party the source states (S-216). Listed by party name, never by size. */
export function partyTally(units: PanchayatUnit[], level: PanchayatElection["level"]): UnitTally {
  const basis = level === "gp" ? "backed" : "party";
  const m = new Map<string, number>(); let notStated = 0;
  for (const u of units) {
    const party = (basis === "backed" ? u.winner?.partyBacked : u.winner?.party)?.trim();
    if (!party) notStated++;
    else m.set(party, (m.get(party) ?? 0) + 1);
  }
  return { basis, rows: [...m.entries()].map(([party, n]) => ({ party, units: n })).sort((a, b) => a.party.localeCompare(b.party)), notStated, units: units.length };
}

/** What differs from the cycle before: counted facts only, worded by the page. */
export interface TrendChange { code: "units_new" | "units_gone" | "reservation_differs" | "source_differs" | "scope_differs"; n?: number }
export interface TrendPoint {
  id: string; year: number; period: string; units: number; posts: number; unopposedPct: number | null; meanTurnoutPct: number | null;
  reservation: ReservationRow[]; women: WomenCount; source: PanchayatSource | null; changes: TrendChange[]; caveats: string[];
}
export interface Trend { level: PanchayatElection["level"]; points: TrendPoint[]; sharedUnits: number; notes: string[] }

/**
 * Compare cycles of one level. Needs at least two cycles with unit rows; says how many units appear in every cycle so a change in the unit list is
 * visible. Each cycle carries its own source (the election's, else the file's) and what changed from the cycle before.
 */
export function trends(elections: PanchayatElection[], level: PanchayatElection["level"], fileSource: PanchayatSource | null = null): Trend {
  const els = elections.filter((e) => e.level === level && e.units?.length).sort((a, b) => a.year - b.year);
  const key = (u: PanchayatUnit) => (u.lgdCode ? `c:${u.lgdCode}` : `n:${norm(u.district)}|${norm(u.mandal)}|${norm(u.name)}`);
  const stated = (u: PanchayatUnit) => (u.reservation ? `${u.reservation.category ?? ""}|${u.reservation.women ?? ""}` : null);
  const sourceOf = (e: PanchayatElection) => e.unitSource ?? fileSource;
  const changesFrom = (prev: PanchayatElection, e: PanchayatElection): TrendChange[] => {
    const before = new Map(prev.units!.map((u) => [key(u), u])); const now = new Set(e.units!.map(key));
    const added = e.units!.filter((u) => !before.has(key(u))).length;
    const gone = prev.units!.filter((u) => !now.has(key(u))).length;
    const differs = e.units!.filter((u) => { const was = before.get(key(u)); return !!was && stated(u) !== null && stated(was) !== null && stated(u) !== stated(was); }).length;
    const src = (x: PanchayatElection) => `${sourceOf(x)?.publisher ?? ""}|${sourceOf(x)?.url ?? ""}`;
    const out: TrendChange[] = [];
    if (added) out.push({ code: "units_new", n: added });
    if (gone) out.push({ code: "units_gone", n: gone });
    if (differs) out.push({ code: "reservation_differs", n: differs });
    if (src(prev) !== src(e)) out.push({ code: "source_differs" });
    if ((prev.scope ?? "") !== (e.scope ?? "")) out.push({ code: "scope_differs" });
    return out;
  };
  const points = els.map((e, i): TrendPoint => {
    const us = e.units!;
    return {
      id: e.id, year: e.year, period: e.period, units: us.length, posts: us.reduce((n, u) => n + u.posts, 0),
      unopposedPct: unopposedFigures(us).unopposedPct, meanTurnoutPct: meanTurnout(us),
      reservation: reservationRows(us), women: womenCount(us), source: sourceOf(e),
      changes: i ? changesFrom(els[i - 1], e) : [], caveats: e.caveats ?? [],
    };
  });
  let shared = 0;
  if (els.length) {
    const sets = els.map((e) => new Set(e.units!.map(key)));
    shared = [...sets[0]].filter((k) => sets.every((s) => s.has(k))).length;
  }
  const notes: string[] = [];
  if (els.length < 2) notes.push("Needs at least two cycles with unit rows to compare.");
  else {
    notes.push("Turnout is the plain average of the units' own turnout, not weighted by electors.");
    if (new Set(points.map((p) => p.units)).size > 1) notes.push("The number of units differs between cycles (new or merged panchayats), so totals are not like for like.");
    notes.push(`${shared} unit(s) appear in every cycle shown.`);
    if (els.some((e) => e.units!.some((u) => u.reservation))) notes.push("Reservation is shown only where the source states it. A unit's reservation can differ between cycles, so one category is not the same set of units from cycle to cycle.");
  }
  return { level, points, sharedUnits: shared, notes };
}
