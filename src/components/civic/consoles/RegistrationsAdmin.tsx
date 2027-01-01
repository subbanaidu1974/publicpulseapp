import { useEffect, useMemo, useState } from "react";
import { fetchGeo, fetchMandalGeo, type GeoCollection, type GeoFeature } from "../../../api/geo";
import { profiles } from "../../../api/profiles";
import { registrationsApi, type RegistrationArea, type RegistrationStats } from "../../../api/registrations";
import GeoMap from "../../maps/GeoMap";
import { Btn } from "../ui";
import { Gate, useGuarded } from "./shared";

type State = "AP" | "TG";
/** Light to dark; the first colour is for areas with nobody yet. */
const SHADES = ["#e5e7eb", "#fed7aa", "#fdba74", "#f97316", "#c2410c", "#7c2d12"];
const shade = (n: number, max: number) => (n === 0 ? SHADES[0] : SHADES[Math.max(1, Math.ceil((n / max) * 5))]);
const districtCode = (f: GeoFeature) => `D-${f.properties.districtLgd}`;
const mandalCode = (f: GeoFeature) => `M-${f.properties.lgdCode}`;
const villageCode = (f: GeoFeature) => `V-${f.properties.code}`;
/** A village known only by a point is drawn as a small eight-sided marker, so it can be seen and selected. */
const marker = (code: string, lon: number, lat: number, nameEn: string): GeoFeature => ({
  type: "Feature", properties: { code, nameEn, pointOnly: true },
  geometry: { type: "Polygon", coordinates: [Array.from({ length: 9 }, (_, i) => [lon + 0.004 * Math.cos((i * Math.PI) / 4), lat + 0.004 * Math.sin((i * Math.PI) / 4)])] },
});

/** The village shapes of one mandal: boundaries where they exist, otherwise a marker at the village's point. */
async function villageShapes(state: State, mandal: string): Promise<{ collection: GeoCollection; attribution: string | null }> {
  const [polys, points] = await Promise.all([
    profiles.villagePolygons(state, mandal) as Promise<{ features: GeoFeature[]; attribution?: string | null }>,
    profiles.villagePoints(state, mandal).catch(() => ({ items: [] as { code: string; lon: number; lat: number; nameEn?: string; en?: string }[] })),
  ]);
  const have = new Set(polys.features.map((f) => String(f.properties.code)));
  const extra = (points.items as { code: string; lon: number; lat: number; nameEn?: string; en?: string }[]).filter((p) => !have.has(p.code)).map((p) => marker(p.code, p.lon, p.lat, p.nameEn ?? p.en ?? p.code));
  return { collection: { type: "FeatureCollection", features: [...polys.features, ...extra] }, attribution: polys.attribution ?? null };
}
const isDark = () => typeof document !== "undefined" && document.documentElement.classList.contains("dark");
const fmt = (n: number) => n.toLocaleString("en-IN");
const NAMES = { AP: "Andhra Pradesh", TG: "Telangana" } as const;
const LEVEL = { district: "District", mandal: "Mandal", village: "Village" } as const;

function Stat({ id, label, value }: { id: string; label: string; value: number }) {
  return (
    <div data-testid={id} className="border border-black dark:border-white p-3">
      <dt className="text-xs">{label}</dt>
      <dd className="text-2xl font-bold">{fmt(value)}</dd>
    </div>
  );
}

function Counts({ title, rows }: { title: string; rows: [string, number][] }) {
  return (
    <table className="w-full border border-black dark:border-white self-start text-sm">
      <caption className="text-left font-bold">{title}</caption>
      <tbody>
        {rows.map(([k, v]) => <tr key={k} className="border-t border-black/20 dark:border-white/20"><td className="p-2">{k}</td><td className="p-2 text-right">{fmt(v)}</td></tr>)}
        {rows.length === 0 && <tr><td className="p-2">None</td></tr>}
      </tbody>
    </table>
  );
}

/** The map and table for one state. Remounted when the state changes, so nothing from the other state lingers. */
function StateView({ state }: { state: State }) {
  const [path, setPath] = useState<RegistrationArea[]>([]); // drill-down: district, then mandal
  const parent = path[path.length - 1]?.code ?? null;
  const top = useGuarded(() => registrationsApi.stats(state, null));
  const [drill, setDrill] = useState<RegistrationStats | null>(null);
  const [drillFailed, setDrillFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setDrill(null); setDrillFailed(false);
    if (parent) registrationsApi.stats(state, parent).then((d) => { if (live) setDrill(d); }).catch(() => { if (live) setDrillFailed(true); });
    return () => { live = false; };
  }, [state, parent]);
  const [geo, setGeo] = useState<GeoCollection | null>(null);
  const [mandalGeo, setMandalGeo] = useState<GeoCollection | null>(null);
  useEffect(() => { let live = true; fetchGeo(state, "district").then((g) => { if (live) setGeo(g); }).catch(() => undefined); return () => { live = false; }; }, [state]);
  useEffect(() => { let live = true; fetchMandalGeo(state).then((g) => { if (live) setMandalGeo(g); }).catch(() => undefined); return () => { live = false; }; }, [state]);
  const district = path[0]?.code ?? null;
  const mandal = path[1]?.code ?? null;
  const [villages, setVillages] = useState<{ mandal: string; collection: GeoCollection; attribution: string | null } | null>(null);
  const [village, setVillage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setVillage(null); setVillages(null);
    if (mandal) villageShapes(state, mandal.slice(2)).then((v) => { if (live) setVillages({ mandal, ...v }); }).catch(() => { if (live) setVillages({ mandal, collection: { type: "FeatureCollection", features: [] }, attribution: null }); });
    return () => { live = false; };
  }, [state, mandal]);
  const districtMandals = useMemo<GeoCollection | null>(
    () => (district && mandalGeo ? { type: "FeatureCollection", features: mandalGeo.features.filter((f) => `D-${f.properties.districtLgd}` === district) } : null),
    [district, mandalGeo]);

  const data = top.data;
  const table = parent ? drill : data;
  // the map shows one level below what is selected: districts, then a district's mandals, then a mandal's villages
  const mapLevel = mandal && villages?.mandal === mandal && villages.collection.features.length ? "village" : district && districtMandals?.features.length ? "mandal" : "district";
  const collection = mapLevel === "village" ? villages!.collection : mapLevel === "mandal" ? districtMandals : geo;
  const keyOf = mapLevel === "village" ? villageCode : mapLevel === "mandal" ? mandalCode : districtCode;
  const countsFrom = mapLevel === "district" ? data : drill;
  const counts = new Map<string, number>((countsFrom?.level === mapLevel ? countsFrom.areas : []).map((a) => [a.code, a.count] as const));
  const max = Math.max(1, ...counts.values());
  const names = new Map<string, string>((collection?.features ?? []).map((f) => [keyOf(f), String(f.properties.district && mapLevel === "district" ? f.properties.district : f.properties.name ?? f.properties.nameEn ?? keyOf(f))] as const));
  const nameOf = (code: string) => names.get(code) ?? code;
  const area = (code: string): RegistrationArea => ({ code, name_en: nameOf(code), name_te: null, count: counts.get(code) ?? 0, last_30_days: 0 });
  const onMap = (code: string) => {
    if (code.startsWith("D-")) setPath([area(code)]);
    else if (code.startsWith("M-")) setPath([path[0], area(code)]);
    else setVillage(code);
  };
  const peak = Math.max(1, ...(data?.daily.map((d) => d.count) ?? []));

  return (
    <Gate state={top.state} onRetry={top.reload}>
      {data && (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            <Stat id="ra-total" label="All registered" value={data.totals.registered} />
            <Stat id="ra-state-total" label={`In ${NAMES[state]}`} value={data.totals.in_state} />
            <Stat id="ra-located" label="Gave a village" value={data.totals.located} />
            <Stat id="ra-unlocated" label="No village yet" value={data.totals.no_location} />
            <Stat id="ra-7" label="New in 7 days" value={data.totals.last_7_days} />
            <Stat id="ra-30" label="New in 30 days" value={data.totals.last_30_days} />
          </dl>
          <div className="grid lg:grid-cols-2 gap-4">
            <div>
              {collection
                ? <GeoMap collection={collection} keyOf={keyOf} colorOf={(k) => shade(counts.get(k) ?? 0, max)} tooltipOf={(k) => `${nameOf(k)}: ${fmt(counts.get(k) ?? 0)} registered`} selectedKey={village} focusKey={village} onSelect={onMap} dark={isDark()} label={`Registrations by ${mapLevel}`} testId="ra-map" className="h-[420px]" />
                : <p role="status">Loading map...</p>}
              <p className="text-xs flex items-center gap-1 mt-1">None {SHADES.map((c) => <span key={c} aria-hidden="true" className="inline-block w-5 h-3 border border-black" style={{ background: c }} />)} {fmt(max)}</p>
              <p className="text-xs" data-testid="ra-map-note">
                {mapLevel === "district" && "District shapes are approximate. Select a district to zoom to its mandals."}
                {mapLevel === "mandal" && "Select a mandal to zoom to its villages. A few mandals have no shape yet: pick them from the table."}
                {mapLevel === "village" && "Village shapes are Census 2011 outlines; small markers are villages known only by a point. Villages with neither are in the table only."}
              </p>
              {mapLevel === "village" && villages?.attribution && <p className="text-xs opacity-70">{villages.attribution}</p>}
              {mandal && villages?.mandal === mandal && villages.collection.features.length === 0 && <p className="text-xs" role="status">No village shapes for this mandal: see the table.</p>}
            </div>
            <div className="space-y-2">
              <nav aria-label="Area" className="text-sm flex flex-wrap gap-2">
                <button type="button" data-testid="ra-crumb-all" className="underline" onClick={() => setPath([])}>All districts</button>
                {path.map((p, i) => <button key={p.code} type="button" className="underline" onClick={() => setPath(path.slice(0, i + 1))}>/ {p.name_en}</button>)}
              </nav>
              {!table && <p role={drillFailed ? "alert" : "status"}>{drillFailed ? "Could not load this area." : "Loading..."}</p>}
              {table && (
                <div className="max-h-[420px] overflow-auto border border-black dark:border-white">
                  <table data-testid="ra-table" className="w-full text-sm">
                    <thead><tr className="text-left"><th className="p-2">{LEVEL[table.level]}</th><th className="p-2 text-right">Registered</th><th className="p-2 text-right">Last 30 days</th><th className="p-2 text-right">Share of state</th></tr></thead>
                    <tbody>
                      {table.areas.map((a) => (
                        <tr key={a.code} className="border-t border-black/20 dark:border-white/20">
                          <td className="p-2"><button type="button" className="underline" data-testid={`ra-row-${a.code}`} aria-pressed={table.level === "village" ? village === a.code : undefined} onClick={() => (table.level === "village" ? setVillage(a.code) : setPath([...path, a]))}>{a.name_en}</button></td>
                          <td className="p-2 text-right">{fmt(a.count)}</td>
                          <td className="p-2 text-right">{fmt(a.last_30_days)}</td>
                          <td className="p-2 text-right">{data.totals.in_state ? `${Math.round((a.count / data.totals.in_state) * 1000) / 10}%` : "-"}</td>
                        </tr>
                      ))}
                      {table.areas.length === 0 && <tr><td className="p-2" colSpan={4}>Nobody has registered here yet.</td></tr>}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
          <div>
            <h3 className="font-bold">New accounts, last 30 days</h3>
            <div role="img" aria-label={`${data.totals.last_30_days} new accounts in the last 30 days, at most ${peak} in one day`} className="flex items-end gap-0.5 h-24 border-b border-black dark:border-white">
              {data.daily.map((d) => <div key={d.date} title={`${d.date}: ${d.count}`} className="flex-1 bg-orange-600" style={{ height: `${(d.count / peak) * 100}%` }} />)}
            </div>
            <p className="text-xs flex justify-between"><span>{data.daily[0]?.date}</span><span>Busiest day: {peak}</span><span>{data.daily[data.daily.length - 1]?.date}</span></p>
          </div>
          <div className="grid sm:grid-cols-3 gap-4">
            <Counts title="By verification level" rows={Object.entries(data.by_tier)} />
            <Counts title="By state" rows={[["Andhra Pradesh", data.by_state.AP], ["Telangana", data.by_state.TG], ["Other", data.by_state.other]]} />
            <Counts title="Accounts with a granted role" rows={Object.entries(data.by_role)} />
          </div>
        </div>
      )}
    </Gate>
  );
}

/**
 * Admin page (#/registrations-admin): where accounts come from, by declared residence. Counts by area only, never a person.
 * English only (operator tool).
 */
export default function RegistrationsAdmin() {
  const [state, setState] = useState<State>("AP");
  return (
    <section data-testid="registrations-admin" aria-labelledby="ra-h" className="space-y-4">
      <h2 id="ra-h" className="text-2xl font-bold">Registrations by place</h2>
      <p><a href="#/" data-testid="ra-back" className="underline text-sm">Back to the app</a></p>
      <p className="text-sm">Counts of accounts by the home village each person declared. Locations are self-declared, not GPS, and no individual is shown.</p>
      <div className="flex gap-2" role="group" aria-label="State">
        {(["AP", "TG"] as State[]).map((s) => <Btn key={s} secondary={state !== s} aria-pressed={state === s} data-testid={`ra-state-${s}`} onClick={() => setState(s)}>{NAMES[s]}</Btn>)}
      </div>
      <div key={state}><StateView state={state} /></div>
    </section>
  );
}
