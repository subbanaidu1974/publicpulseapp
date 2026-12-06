/**
 * The mandals and gram panchayats shown on a constituency page (S-217). Mandals come from the per-seat unit list (ac-units.json), panchayats from the
 * Local Government Directory by the mandal it derives for them. A mandal listed under more than one seat is shown whole and marked, never split.
 * A result is shown only when a loaded unit row was matched to that panchayat.
 */
import type { JoinedUnit, LgdFile } from "./panchayatUnits";

/** The part of data/generated/geo/ac-units.json used here, for one state: seat number -> its mandal codes. */
export type SeatUnits = Record<string, { mandals?: (string | number)[] }>;

export interface SeatResult { winner: string | null; partyBacked: string | null; unopposed: boolean | null; turnoutPct: number | null; matchedBy: "code" | "name" }
export interface SeatPanchayat { lgd: string; name: string; nameTe: string | null; result: SeatResult | null }
export interface SeatMandal { code: string; name: string; /** other seats whose list also holds this mandal */ sharedWith: number[]; panchayats: SeatPanchayat[] }
export interface SeatList {
  mandals: SeatMandal[];
  /** Gram panchayats of the whole state for which the directory gives no mandal: they appear under no seat. */
  withoutMandal: number;
}

/** Null when the seat is not in the unit list. `latest` is the joined rows of the newest loaded gram panchayat election, or null when none is loaded. */
export function seatPanchayats(lgd: LgdFile, seats: SeatUnits, acNo: number, latest: JoinedUnit[] | null): SeatList | null {
  const seat = seats[String(acNo)];
  if (!seat) return null;
  const names = new Map(lgd.mandals.map((m) => [String(m[0]), String(m[1])]));
  const results = new Map((latest ?? []).filter((u) => u.matchedLgd).map((u) => [u.matchedLgd!, u]));
  const byMandal = new Map<string, SeatPanchayat[]>(); let withoutMandal = 0;
  for (const g of lgd.gps) {
    const mandal = String(g[3] ?? "");
    if (!names.has(mandal)) { withoutMandal++; continue; }
    const lgdCode = String(g[0]); const u = results.get(lgdCode);
    const row: SeatPanchayat = {
      lgd: lgdCode, name: String(g[1]), nameTe: String(g[2] ?? "") || null,
      result: u ? { winner: u.winner?.name ?? null, partyBacked: u.winner?.partyBacked ?? null, unopposed: u.unopposed ?? null, turnoutPct: u.turnoutPct ?? null, matchedBy: u.match === "name" ? "name" : "code" } : null,
    };
    const list = byMandal.get(mandal); if (list) list.push(row); else byMandal.set(mandal, [row]);
  }
  const mandals = (seat.mandals ?? []).map(String).map((code): SeatMandal => ({
    code, name: names.get(code) ?? code,
    sharedWith: Object.entries(seats).filter(([no, s]) => no !== String(acNo) && (s.mandals ?? []).map(String).includes(code)).map(([no]) => Number(no)).sort((a, b) => a - b),
    panchayats: (byMandal.get(code) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
  })).sort((a, b) => a.name.localeCompare(b.name));
  return { mandals, withoutMandal };
}
