import { analytics } from "../../api/analytics";
import { useApi } from "../../api/useApi";
import type { StateCode } from "../../lib/states";
import { browseHash } from "../../lib/panchayatUrl";
import type { SeatPanchayat } from "../../lib/panchayatSeats";
import { Section } from "../profiles/common";
import { useAT, type AKey } from "./analyticsText";
import { SourceLine } from "./PanchayatTrends";

/**
 * The mandals and gram panchayats of one assembly constituency (S-217). A mandal that also belongs to another seat is marked and shown whole.
 * A panchayat shows a result only when a loaded unit row was matched to it; otherwise it says "not loaded".
 */
export default function PanchayatSeat({ state, acNo, mandalNames }: { state: StateCode; acNo: number; mandalNames: Record<string, string> }) {
  const { a, lang } = useAT();
  const s = useApi(() => analytics.panchayatSeat(state, acNo), [state, acNo]);
  const k = (key: string) => a(`an2.pn.s.${key}` as AKey);
  const d = s.data && s.data.state === state && s.data.acNo === acNo ? s.data : null;
  const result = (g: SeatPanchayat) => {
    const r = g.result;
    if (!r) return <span className="text-slate-600">{k("notLoaded")}</span>;
    const parts = [r.winner, r.partyBacked ? `${a("an2.pn.b.backed")}: ${r.partyBacked}` : null, r.unopposed ? k("unopposed") : null, r.turnoutPct != null ? `${a("an2.pn.turnout")} ${r.turnoutPct}%` : null];
    return <span>{d!.election!.year}: {parts.filter(Boolean).join(", ")}</span>;
  };
  return (
    <Section title={k("title")} testId="profile-panchayats">
      {s.error ? <p role="status" className="text-xs font-sans">{k("error")}</p> : !d || !d.available ? null : (
        <div className="space-y-1 text-xs font-sans">
          {d.fixture && <p data-testid="profile-panchayat-fixture" role="note" className="border-2 border-red-700 bg-red-50 text-red-900 font-bold p-2">{a("an2.pn.b.fixture")}</p>}
          <p data-testid="profile-panchayat-status">{d.loaded ? k("from").replace("{y}", String(d.election!.year)) : k("none")}</p>
          {d.source && <p className="text-[10px]"><SourceLine source={d.source} /></p>}
          {d.mandals.map((m) => (
            <details key={m.code} data-testid="profile-panchayat-mandal" data-code={m.code} data-shared={m.sharedWith.length > 0} className="border border-black/30">
              <summary className="cursor-pointer min-h-[44px] flex flex-wrap items-center gap-x-2 px-2">
                <strong>{mandalNames[m.code] ?? m.name}</strong>
                <span>{k("count").replace("{n}", String(m.panchayats.length))}</span>
              </summary>
              <div className="px-2 pb-2 space-y-1">
                {m.sharedWith.length > 0 && <p data-testid="profile-panchayat-shared" className="border-l-2 border-amber-600 pl-2">{k("shared").replace("{n}", m.sharedWith.map((n) => `#${n}`).join(", "))}</p>}
                {m.panchayats.length === 0 ? <p>{k("noGps")}</p> : (
                  <ul className="space-y-0.5">
                    {m.panchayats.map((g) => (
                      <li key={g.lgd} data-testid="profile-panchayat" data-loaded={!!g.result} className="flex flex-wrap justify-between gap-x-3 border-b border-black/10 py-0.5">
                        <span>{lang === "te" && g.nameTe ? g.nameTe : g.name}</span>{result(g)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </details>
          ))}
          {d.withoutMandal > 0 && <p className="text-[10px] text-slate-600" data-testid="profile-panchayat-without">{k("withoutMandal").replace("{n}", d.withoutMandal.toLocaleString("en-IN"))}</p>}
          <p><a className="underline inline-block py-2" data-testid="profile-panchayat-browse" href={browseHash({}, state)}>{k("open")}</a></p>
        </div>
      )}
    </Section>
  );
}
