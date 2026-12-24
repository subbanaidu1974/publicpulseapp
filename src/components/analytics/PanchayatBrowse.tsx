import { useEffect, useRef, useState } from "react";
import { analytics } from "../../api/analytics";
import { useApi } from "../../api/useApi";
import { browseHash, parseBrowseHash, type BrowseView } from "../../lib/panchayatUrl";
import { useStateCtx } from "../../state/StateContext";
import { useAT, type AKey } from "./analyticsText";
import { fnum, fpct } from "./common";
import PanchayatTrends, { PartyCounts, SourceLine } from "./PanchayatTrends";

/** The view held in the address (S-214). Moving to another place adds a history entry; typing and paging replace it. */
function useBrowseView(state: string): [BrowseView, (next: BrowseView, push?: boolean) => void] {
  const [view, setView] = useState<BrowseView>(() => parseBrowseHash(window.location.hash, state));
  useEffect(() => {
    const on = () => setView(parseBrowseHash(window.location.hash, state));
    on();
    window.addEventListener("hashchange", on); window.addEventListener("popstate", on);
    return () => { window.removeEventListener("hashchange", on); window.removeEventListener("popstate", on); };
  }, [state]);
  const go = (next: BrowseView, push = false) => {
    const url = window.location.pathname + window.location.search + browseHash(next, state);
    try { window.history[push ? "pushState" : "replaceState"](null, "", url); } catch { /* ignore */ }
    setView(next);
  };
  return [view, go];
}

/**
 * Browse panchayat results by place (S-214), count the stated parties (S-216) and compare cycles (S-215). Shows nothing until a unit-level file with a
 * stated source is loaded; until then it says so. Sample data used in tests carries a loud banner. Places are listed by name, never ranked.
 */
export default function PanchayatBrowse() {
  const { a, lang } = useAT();
  const { state } = useStateCtx();
  const [view, go] = useBrowseView(state);
  const { election, district, mandal, page } = view;
  const q = view.q ?? "";
  const u = useApi(() => analytics.panchayatUnits(state, { election, district, mandal, q: q.trim() || undefined, page }), [state, election, district, mandal, q, page]);
  const t = useApi(() => analytics.panchayatTrends(state), [state]);
  const na = a("an2.na");
  const k = (key: string) => a(`an2.pn.${key}` as AKey);
  const d = u.data;
  // S-218: after a drill-down, breadcrumb or page button, the focus goes to the new results (the button that was pressed is usually gone or disabled).
  const results = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const goAndFocus = (next: BrowseView, push = false) => { moveFocus.current = true; go(next, push); };
  useEffect(() => {
    if (moveFocus.current && results.current) { results.current.focus(); moveFocus.current = false; }
  }, [d]);
  const narrowed = !!(election || district || mandal || q || page);
  const chip = "px-3 py-2 text-xs border border-black min-h-[44px] bg-white underline disabled:opacity-50 disabled:no-underline";
  if (!d) {
    if (!u.error || !narrowed) return null;
    return (
      <section data-testid="panchayat-browse" className="space-y-2">
        <h3 className="text-xs font-bold">{k("b.title")}</h3>
        <p role="status" className="text-sm border border-dashed border-black/40 p-3">{k("b.badView")}</p>
        <button type="button" data-testid="panchayat-reset" className={chip} onClick={() => go({})}>{k("b.all")}</button>
      </section>
    );
  }
  if (!d.loaded) return (
    <section data-testid="panchayat-browse" className="space-y-2">
      <h3 className="text-xs font-bold">{k("b.title")}</h3>
      <p data-testid="panchayat-browse-empty" role="status" className="text-sm border border-dashed border-black/40 p-3">{k("b.none")}</p>
      {d.problems.length > 0 && <ul lang="en" data-testid="panchayat-browse-problems" className="text-xs list-disc pl-5">{d.problems.map((x) => <li key={x}>{x}</li>)}</ul>}
    </section>
  );
  const matchLabel = (m: string) => k(`b.m.${m}`);
  const pages = d.pages ?? 1;
  const at = d.page ?? 1;
  const groupLabel = d.view === "district" ? k("b.district") : k("b.mandal");
  const place = [district, mandal].filter(Boolean).join(", ") || k("b.all");
  // Read out without moving the focus: what the list now holds (typing in the search box changes it).
  const listed = d.units?.length ?? 0;
  const groups = d.groups?.length ?? 0;
  const pageOf = (n: number) => k("b.pageOf").replace("{n}", String(n)).replace("{m}", String(pages));
  const announce = listed ? `${place}: ${k("b.showing").replace("{n}", String(listed)).replace("{m}", String(d.unitTotal ?? listed))}${pages > 1 ? `, ${pageOf(at)}` : ""}` : groups ? `${place}: ${groupLabel} ${groups}` : k("b.empty");
  return (
    <section data-testid="panchayat-browse" className="space-y-3 border-t border-black/20 pt-3" aria-busy={u.loading}>
      <h3 className="text-xs font-bold">{k("b.title")}</h3>
      <p role="status" className="sr-only" data-testid="panchayat-announce">{u.loading ? "" : announce}</p>
      {d.fixture && <p data-testid="panchayat-fixture" role="alert" className="border-2 border-red-700 bg-red-50 text-red-900 font-bold p-2 text-sm">{k("b.fixture")}</p>}

      <div className="flex flex-wrap items-end gap-3 border border-black/30 p-2 bg-slate-50">
        <label className="text-xs space-y-1 max-w-full">
          <span className="block font-bold">{k("b.election")}</span>
          <select data-testid="panchayat-election" value={d.election?.id} onChange={(e) => go({ election: e.target.value }, true)} className="max-w-full border border-black px-2 py-1 text-sm min-h-[44px] bg-white">
            {d.elections.map((e) => <option key={e.id} value={e.id}>{a(`an2.pn.level.${e.level}` as AKey)} {e.year}</option>)}
          </select>
        </label>
        <label className="text-xs space-y-1 grow min-w-[10rem]">
          <span className="block font-bold">{k("b.search")}</span>
          <input data-testid="panchayat-search" type="search" value={q} maxLength={100} onChange={(e) => go({ election, district, mandal, q: e.target.value || undefined })} placeholder={k("b.searchPh")} className="w-full border border-black px-2 py-1 text-sm min-h-[44px] bg-white" />
        </label>
      </div>
      {d.source && <p className="text-[11px]"><SourceLine source={d.source} /></p>}

      <nav aria-label={k("b.crumbs")} data-testid="panchayat-crumbs" className="text-xs flex flex-wrap gap-2 items-center">
        <button type="button" className={chip} aria-current={district ? undefined : "page"} onClick={() => goAndFocus({ election }, true)}>{k("b.all")}</button>
        {district && <><span aria-hidden="true">/</span><button type="button" className={chip} aria-current={mandal ? undefined : "page"} onClick={() => goAndFocus({ election, district }, true)}>{district}</button></>}
        {mandal && <><span aria-hidden="true">/</span><span className="font-bold" aria-current="page">{mandal}</span></>}
      </nav>

      <div ref={results} tabIndex={-1} role="group" aria-label={place} data-testid="panchayat-results">
      {d.groups && d.groups.length > 0 && (
        <div>
          <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={d.view === "district" ? k("b.district") : k("b.mandal")}>
            <table data-testid="panchayat-groups" className="w-full text-left border-collapse text-xs">
              <caption className="sr-only">{d.view === "district" ? k("b.district") : k("b.mandal")}</caption>
              <thead><tr>{[d.view === "district" ? k("b.district") : k("b.mandal"), k("b.units"), k("b.posts"), k("b.unopp"), k("b.turnout")].map((h) => <th key={h} scope="col" className="border-b border-black/30 py-1 pr-3 font-bold">{h}</th>)}</tr></thead>
              <tbody>
                {d.groups.map((g) => (
                  <tr key={g.key} data-testid="panchayat-group" data-key={g.key}>
                    <th scope="row" className="border-b border-black/10 py-1 pr-3 font-bold">
                      <button type="button" className={`${chip} text-left font-bold`} data-testid="panchayat-open" aria-label={`${k("b.open")} ${g.name}`} onClick={() => goAndFocus(d.view === "district" ? { election, district: g.key } : { election, district, mandal: g.key }, true)}>{g.name}</button>
                    </th>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{fnum(g.units, na)}</td>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{fnum(g.posts, na)}</td>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{g.unopposed == null ? na : `${g.unopposed} (${g.unopposedPct}%)`}</td>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{g.meanTurnoutPct == null ? na : fpct(g.meanTurnoutPct, na)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] mt-1">{k("b.turnoutNote")}</p>
        </div>
      )}

      {d.units && d.units.length > 0 && (
        <div>
          <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={k("b.panchayat")}>
            <table data-testid="panchayat-units" className="w-full text-left border-collapse text-xs">
              <caption className="sr-only">{k("b.panchayat")}</caption>
              <thead><tr>{[k("b.panchayat"), k("b.mandal"), k("b.posts"), a("an2.pn.turnout"), k("t.category"), k("b.winner"), k("b.match")].map((h) => <th key={h} scope="col" className="border-b border-black/30 py-1 pr-3 font-bold">{h}</th>)}</tr></thead>
              <tbody>
                {d.units.map((x) => (
                  <tr key={x.id} data-testid="panchayat-unit" data-match={x.match}>
                    <th scope="row" className="border-b border-black/10 py-1 pr-3 font-bold">{lang === "te" && x.nameTe ? x.nameTe : x.name}<span className="block text-[10px] font-normal">{x.district}</span></th>
                    <td className="border-b border-black/10 py-1 pr-3">{x.mandal ?? na}</td>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{x.unopposed ? `${x.posts} (${k("b.unopp")})` : x.posts}</td>
                    <td className="border-b border-black/10 py-1 pr-3 font-mono">{x.turnoutPct == null ? na : fpct(x.turnoutPct, na)}</td>
                    <td className="border-b border-black/10 py-1 pr-3">{x.reservation?.category ? k(`t.cat.${x.reservation.category}`) : k("t.cat.none")}{x.reservation?.women ? <span className="block text-[10px]">{k("t.womenReserved")}</span> : null}</td>
                    <td className="border-b border-black/10 py-1 pr-3">{x.winner ? <>{x.winner.name}{x.winner.partyBacked && <span className="block text-[10px]">{k("b.backed")}: {x.winner.partyBacked}</span>}{x.winner.party && <span className="block text-[10px]">{a("an2.pn.party")}: {x.winner.party}</span>}</> : na}</td>
                    <td className="border-b border-black/10 py-1 pr-3">{matchLabel(x.match)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] mt-1" data-testid="panchayat-unit-count">{k("b.showing").replace("{n}", String(d.units.length)).replace("{m}", String(d.unitTotal ?? d.units.length))}</p>
          {pages > 1 && (
            <nav aria-label={k("b.pages")} data-testid="panchayat-pager" className="flex flex-wrap items-center gap-2 mt-1">
              <button type="button" data-testid="panchayat-prev" className={chip} disabled={at <= 1} aria-label={at > 1 ? `${k("b.prev")}: ${pageOf(at - 1)}` : undefined} onClick={() => goAndFocus({ ...view, page: at - 1 })}>{k("b.prev")}</button>
              <span className="text-xs" data-testid="panchayat-page-of">{pageOf(at)}</span>
              <button type="button" data-testid="panchayat-next" className={chip} disabled={at >= pages} aria-label={at < pages ? `${k("b.next")}: ${pageOf(at + 1)}` : undefined} onClick={() => goAndFocus({ ...view, page: at + 1 })}>{k("b.next")}</button>
            </nav>
          )}
        </div>
      )}
      </div>
      {d.view === "search" && (d.units?.length ?? 0) === 0 && <p data-testid="panchayat-browse-nomatch" className="text-sm border border-dashed border-black/40 p-3">{k("b.empty")}</p>}

      {d.tally && d.tally.units > 0 && <PartyCounts tally={d.tally} />}

      {d.join && d.election?.level === "gp" && (
        <div data-testid="panchayat-join" className="text-[11px] space-y-1">
          <p><strong>{k("b.join")}:</strong> {k("b.joinSummary").replace("{c}", String(d.join.byCode)).replace("{n}", String(d.join.byName)).replace("{u}", String(d.join.unmatched)).replace("{x}", String(d.join.conflicts)).replace("{t}", String(d.join.total))}</p>
          {d.join.unmatchedNames.length > 0 && <p>{k("b.unmatchedList")}: {d.join.unmatchedNames.join("; ")}</p>}
        </div>
      )}

      {t.data?.loaded && t.data.trends.length > 0 && <PanchayatTrends trends={t.data.trends} />}
      <ul lang="en" className="text-[11px] list-disc pl-5 space-y-1">{d.notes.map((n) => <li key={n}>{n}</li>)}</ul>
    </section>
  );
}
