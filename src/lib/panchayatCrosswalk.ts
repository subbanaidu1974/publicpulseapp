/**
 * Pairs a results source's (district, mandal) spelling with the LGD directory's, from evidence only (S-213): the village names listed under the
 * source mandal must mostly be village or panchayat names of one directory mandal, and of no other one. Spellings are never compared for likeness; names are
 * equal only under the fixed variants of spellingKey.
 * A pair that falls short of the thresholds is left out, so its rows stay unmatched.
 */
import type { PanchayatUnit } from "./panchayat";
import { norm, spellingKey, type LgdFile } from "./panchayatUnits";

export interface PlacePair { district: string; mandal: string; lgdDistrict: string; lgdMandal: string; shared: number; of: number; nextBest: number }
export const MIN_SHARED = 5, MIN_SHARE = 0.5;

export const placeKey = (district: string | null | undefined, mandal: string | null | undefined): string => `${norm(district)}|${norm(mandal)}`;

export function buildCrosswalk(lgd: LgdFile, elections: PanchayatUnit[][]): PlacePair[] {
  const dist = new Map(lgd.districts.map((d) => [String(d[0]), String(d[1])]));
  const targets = new Map<string, { district: string; mandal: string }>();   // mandal code -> names
  const byKey = new Map<string, string>();                                   // district|mandal -> mandal code
  for (const m of lgd.mandals) {
    const t = { district: dist.get(String(m[2])) ?? "", mandal: String(m[1]) };
    targets.set(String(m[0]), t); byKey.set(placeKey(t.district, t.mandal), String(m[0]));
  }
  const holders = new Map<string, Set<string>>();                            // village or panchayat name -> mandal codes
  const hold = (name: unknown, mandal: unknown) => {
    const n = spellingKey(String(name)); const m = String(mandal);
    if (!n || !targets.has(m)) return;
    (holders.get(n) ?? holders.set(n, new Set()).get(n)!).add(m);
  };
  for (const v of lgd.villages ?? []) hold(v[1], v[3]);
  for (const g of lgd.gps) hold(g[1], g[3]);

  const sources = new Map<string, { district: string; mandal: string; names: Set<string> }>();
  for (const u of elections.flat()) {
    if (!u.mandal) continue;
    const k = placeKey(u.district, u.mandal);
    if (byKey.has(k)) continue;
    (sources.get(k) ?? sources.set(k, { district: u.district, mandal: u.mandal, names: new Set() }).get(k)!).names.add(spellingKey(u.name));
  }

  const found = new Map<string, PlacePair & { code: string }>();
  for (const [k, s] of sources) {
    const count = new Map<string, number>();
    for (const n of s.names) for (const m of holders.get(n) ?? []) count.set(m, (count.get(m) ?? 0) + 1);
    const [best, next] = [...count].sort((a, b) => b[1] - a[1]);
    if (!best || best[1] < MIN_SHARED || best[1] / s.names.size < MIN_SHARE || (next?.[1] ?? 0) * 2 >= best[1]) continue;
    const t = targets.get(best[0])!;
    found.set(k, { district: s.district, mandal: s.mandal, lgdDistrict: t.district, lgdMandal: t.mandal, shared: best[1], of: s.names.size, nextBest: next?.[1] ?? 0, code: best[0] });
  }
  // Within one election a directory mandal can stand for one source mandal only; where two claim it, the paired ones are dropped.
  const drop = new Set<string>();
  for (const units of elections) {
    const claims = new Map<string, Set<string>>();
    for (const u of units) {
      const k = placeKey(u.district, u.mandal); const code = byKey.get(k) ?? found.get(k)?.code;
      if (code) (claims.get(code) ?? claims.set(code, new Set()).get(code)!).add(k);
    }
    for (const keys of claims.values()) if (keys.size > 1) for (const k of keys) if (found.has(k)) drop.add(k);
  }
  return [...found].filter(([k]) => !drop.has(k)).map(([, { code: _code, ...pair }]) => pair)
    .sort((a, b) => a.district.localeCompare(b.district) || a.mandal.localeCompare(b.mandal));
}
