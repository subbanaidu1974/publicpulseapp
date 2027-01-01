import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css"; // bundled from node_modules (self-hosted, no CDN)
import type { GeoCollection, GeoFeature } from "../../api/geo";
import { useT } from "../../i18n";
import { addBasemap, addTeluguPlaces } from "./basemap";
import { NO_DATA } from "./mapModel";

export interface GeoMapProps {
  collection: GeoCollection;
  /** stable identity of a feature (also used for selection and table highlight) */
  keyOf: (f: GeoFeature) => string;
  colorOf: (key: string) => string;
  tooltipOf: (key: string) => string;
  selectedKey?: string | null;
  activeKey?: string | null;
  onSelect?: (key: string) => void;
  /** zoom to this one shape; the whole collection is shown again when the collection changes */
  focusKey?: string | null;
  dark: boolean;
  label: string;
  describedBy?: string;
  testId?: string;
  className?: string;
}

export default function GeoMap(p: GeoMapProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.GeoJSON | null>(null);
  const bg = useRef<L.Layer | null>(null);
  const [hasBg, setHasBg] = useState(false);
  const { lang } = useT();
  const layers = useRef(new Map<string, L.Path>());
  const cb = useRef(p);
  cb.current = p;
  const fitted = useRef<GeoCollection | null>(null);
  const touched = useRef(false); // the person has used the map: stop re-fitting it

  // show the whole collection. A box with no size (hidden tab or pane, not laid out yet) is left alone: Leaflet would zoom all the way in.
  const fit = () => {
    const m = map.current, g = layer.current, box = el.current;
    if (!m || !g || !box || box.clientWidth < 50 || box.clientHeight < 50) return;
    m.invalidateSize({ animate: false });
    const b = g.getBounds();
    if (b.isValid()) m.fitBounds(b, { padding: [8, 8], animate: false });
  };

  // create the map once
  useEffect(() => {
    const box = el.current;
    if (!box) return;
    const m = L.map(box, { attributionControl: true, scrollWheelZoom: false, zoomSnap: 0.25, preferCanvas: false });
    m.attributionControl.setPrefix(false);
    m.setView([16.5, 79.5], 6); // placeholder view until polygons arrive
    map.current = m;
    const use = () => { touched.current = true; };
    const used = ["pointerdown", "keydown", "dblclick"] as const;
    for (const e of used) box.addEventListener(e, use, true);
    // Leaflet only notices window resizes: follow the box itself, and re-fit until the person takes over the view
    const watch = new ResizeObserver(() => {
      if (!box.clientWidth || !box.clientHeight) return;
      if (touched.current) m.invalidateSize({ animate: false });
      else fit();
    });
    watch.observe(box);
    return () => {
      watch.disconnect();
      for (const e of used) box.removeEventListener(e, use, true);
      m.remove(); map.current = null; layer.current = null; fitted.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // self-hosted OpenStreetMap background when the server has it (S-191); plain shapes otherwise
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    let live = true;
    bg.current?.remove(); bg.current = null; setHasBg(false);
    let names: L.Layer | null = null;
    void addBasemap(m, p.dark, lang === "te" ? "te" : "en").then(async (l) => {
      if (!l) return;
      if (!live || map.current !== m) { l.remove(); return; }
      bg.current = l; setHasBg(true);
      if (lang === "te") { // the tiles carry no Telugu names: town names come from our own Wikidata list (S-192)
        names = await addTeluguPlaces(m);
        if (!live) names?.remove();
      }
    });
    return () => { live = false; bg.current?.remove(); bg.current = null; names?.remove(); };
  }, [p.dark, lang]);

  // (re)build polygons when the collection changes
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    layer.current?.remove();
    layers.current.clear();
    const g = L.geoJSON(p.collection as any, {
      style: (f) => baseStyle(cb.current, cb.current.keyOf(f as GeoFeature), !!bg.current),
      onEachFeature: (f, l) => {
        const key = cb.current.keyOf(f as GeoFeature);
        layers.current.set(key, l as L.Path);
        l.bindTooltip(() => cb.current.tooltipOf(key), { sticky: true, direction: "top", className: "pp-map-tip" });
        l.on("click", () => cb.current.onSelect?.(key));
      },
    }).addTo(m);
    layer.current = g;
    if (fitted.current !== p.collection) {
      fitted.current = p.collection;
      touched.current = false;
      fit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.collection]);

  // zoom to one shape when asked
  useEffect(() => {
    const m = map.current;
    const l = p.focusKey ? (layers.current.get(p.focusKey) as L.Polygon | undefined) : undefined;
    if (!m || !l) return;
    touched.current = true;
    m.fitBounds(l.getBounds(), { padding: [90, 90], maxZoom: 13, animate: false });
  }, [p.focusKey, p.collection]);

  // recolour / reselect without rebuilding
  useEffect(() => {
    for (const [key, l] of layers.current) l.setStyle(baseStyle(p, key, hasBg));
    const sel = p.selectedKey ? layers.current.get(p.selectedKey) : undefined;
    sel?.bringToFront();
  }, [p.colorOf, p.selectedKey, p.activeKey, p.dark, p.collection, hasBg]);

  // table hover/focus -> open the same tooltip on the map
  useEffect(() => {
    layers.current.forEach((l) => l.closeTooltip());
    if (p.activeKey) layers.current.get(p.activeKey)?.openTooltip();
  }, [p.activeKey]);

  return (
    <div
      ref={el}
      data-testid={p.testId ?? "geo-map"}
      role="group"
      aria-label={p.label}
      aria-describedby={p.describedBy}
      className={p.className ?? "h-[360px] sm:h-[460px] w-full"}
      // Leaflet gives its layers z-index 200 to 1000; isolation keeps them inside this box, under the sticky header (z-50).
      style={{ background: p.dark ? "#1b1a17" : "#efece3", isolation: "isolate" }}
    />
  );
}

function baseStyle(p: GeoMapProps, key: string, background: boolean): L.PathOptions {
  const selected = p.selectedKey === key;
  const active = p.activeKey === key;
  const edge = p.dark ? "#EADCC6" : "#121212";
  return {
    fillColor: p.colorOf(key) || NO_DATA,
    fillOpacity: background ? 0.72 : 0.9, // a little see-through over the background map
    color: selected ? edge : p.dark ? "#3a372f" : "#6b665a",
    weight: selected ? 3 : active ? 2.5 : 0.8,
    opacity: 1,
  };
}
