import type { PanchayatTrendsResponse } from "../../api/analytics";
import type { PanchayatSource } from "../../lib/panchayat";
import type { ReservationKey, Trend, UnitTally } from "../../lib/panchayatUnits";
import { useAT, type AKey } from "./analyticsText";
import { fnum, fpct } from "./common";

const TH = "border-b border-black/30 py-1 pr-3 font-bold";
const TD = "border-b border-black/10 py-1 pr-3 font-mono";

export function SourceLine({ source }: { source: PanchayatSource }) {
  const { a } = useAT();
  const web = /^https?:/.test(source.url);
  return (
    <span data-testid="panchayat-row-source">
      {a("an2.pn.source")}: {web ? <a className="underline" href={source.url} target="_blank" rel="noopener noreferrer">{source.publisher}</a> : source.publisher}, {source.licence}, {source.retrieved}
    </span>
  );
}

/** Units by the party the source states (S-216): "backed" for gram panchayats, the published party for MPTC and ZPTC. Listed by party name. */
export function PartyCounts({ tally }: { tally: UnitTally }) {
  const { a } = useAT();
  const k = (key: string) => a(`an2.pn.t.${key}` as AKey);
  const na = a("an2.na");
  return (
    <div data-testid="panchayat-party-counts" data-basis={tally.basis} className="space-y-1">
      <p className="text-xs font-bold">{k(tally.basis === "backed" ? "backedTitle" : "partyTitle")}</p>
      {tally.basis === "backed" && <p className="text-[11px]">{k("backedNote")}</p>}
      {tally.rows.length > 0 && (
        <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={k(tally.basis === "backed" ? "backedTitle" : "partyTitle")}>
          <table className="text-left border-collapse text-xs">
            <caption className="sr-only">{k(tally.basis === "backed" ? "backedTitle" : "partyTitle")}</caption>
            <thead><tr><th scope="col" className={TH}>{a("an2.pn.party")}</th><th scope="col" className={TH}>{k(tally.basis === "backed" ? "backedCol" : "wonCol")}</th></tr></thead>
            <tbody>{tally.rows.map((r) => <tr key={r.party} data-testid="panchayat-party-row"><th scope="row" className="border-b border-black/10 py-1 pr-3 font-bold">{r.party}</th><td className={TD}>{fnum(r.units, na)}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="text-[11px]" data-testid="panchayat-party-notstated">{k("notStated").replace("{n}", String(tally.notStated)).replace("{t}", String(tally.units))}</p>
    </div>
  );
}

/** Cycle-to-cycle tables, by reservation category, each cycle with its own source and what changed (S-215). */
export default function PanchayatTrends({ trends }: { trends: PanchayatTrendsResponse["trends"] }) {
  const { a } = useAT();
  const na = a("an2.na");
  const b = (key: string) => a(`an2.pn.b.${key}` as AKey);
  const k = (key: string) => a(`an2.pn.t.${key}` as AKey);
  const category = (c: ReservationKey) => k(`cat.${c}`);
  const head = (cells: string[]) => <thead><tr>{cells.map((h) => <th key={h} scope="col" className={TH}>{h}</th>)}</tr></thead>;
  const table = (tr: Trend) => (
    <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={`${b("trends")}: ${a(`an2.pn.level.${tr.level}` as AKey)}`}>
      <table className="w-full text-left border-collapse text-xs">
        <caption className="sr-only">{b("trends")}</caption>
        {head([b("year"), b("units"), b("posts"), b("unopp"), b("turnout")])}
        <tbody>
          {tr.points.map((p) => (
            <tr key={p.id} data-testid="panchayat-trend-row">
              <th scope="row" className="border-b border-black/10 py-1 pr-3 font-bold">{p.year}</th>
              <td className={TD}>{fnum(p.units, na)}</td>
              <td className={TD}>{fnum(p.posts, na)}</td>
              <td className={TD}>{p.unopposedPct == null ? na : `${p.unopposedPct}%`}</td>
              <td className={TD}>{p.meanTurnoutPct == null ? na : fpct(p.meanTurnoutPct, na)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <div data-testid="panchayat-trends" className="space-y-3 border-t border-black/20 pt-3">
      <h3 className="text-xs font-bold">{b("trends")}</h3>
      {trends.map((tr) => (
        <div key={tr.level} data-testid="panchayat-trend" data-level={tr.level} className="space-y-2">
          <p className="text-xs font-bold">{a(`an2.pn.level.${tr.level}` as AKey)}</p>
          {tr.points.length < 2 ? <p className="text-[11px]">{b("trendNone")}</p> : table(tr)}
          <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={`${k("reservation")}: ${a(`an2.pn.level.${tr.level}` as AKey)}`}>
            <table data-testid="panchayat-reservation" className="w-full text-left border-collapse text-xs">
              <caption className="text-left font-bold py-1">{k("reservation")}</caption>
              {head([b("year"), k("category"), b("units"), b("posts"), b("unopp"), b("turnout")])}
              <tbody>
                {tr.points.flatMap((p) => p.reservation.map((r) => (
                  <tr key={`${p.id}:${r.category}`} data-testid="panchayat-reservation-row" data-year={p.year} data-category={r.category}>
                    <th scope="row" className="border-b border-black/10 py-1 pr-3 font-bold">{p.year}</th>
                    <td className="border-b border-black/10 py-1 pr-3">{category(r.category)}</td>
                    <td className={TD}>{fnum(r.units, na)}</td>
                    <td className={TD}>{fnum(r.posts, na)}</td>
                    <td className={TD}>{r.unopposed == null ? na : `${r.unopposed} (${r.unopposedPct}%)`}</td>
                    <td className={TD}>{r.meanTurnoutPct == null ? na : fpct(r.meanTurnoutPct, na)}</td>
                  </tr>
                )))}
              </tbody>
            </table>
          </div>
          <ul className="text-[11px] space-y-2">
            {tr.points.map((p) => (
              <li key={p.id} data-testid="panchayat-cycle" data-year={p.year} className="border-l-2 border-black/30 pl-2 space-y-0.5">
                <strong>{p.year}</strong>
                <span className="block">{k("women").replace("{y}", String(p.women.reserved)).replace("{n}", String(p.women.notReserved)).replace("{u}", String(p.women.notStated))}</span>
                {p.changes.length > 0 && <span className="block" data-testid="panchayat-changes">{k("changed")}: {p.changes.map((c) => k(`ch.${c.code}`).replace("{n}", String(c.n ?? ""))).join("; ")}</span>}
                {p.caveats.map((c) => <span key={c} lang="en" className="block">{c}</span>)}
                {p.source && <span className="block"><SourceLine source={p.source} /></span>}
              </li>
            ))}
          </ul>
          <ul lang="en" className="text-[11px] list-disc pl-5" data-testid="panchayat-trend-notes">{tr.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>
      ))}
    </div>
  );
}
