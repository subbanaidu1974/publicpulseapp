/**
 * The address of one view of the panchayat browser (S-214), kept after the hash so it can be copied and shared:
 * #/analytics/panchayat?st=TG&election=..&district=..&mandal=..&q=..&page=2
 */
export interface BrowseView { election?: string; district?: string; mandal?: string; q?: string; page?: number }

export const BROWSE_BASE = "#/analytics/panchayat";
const MAX = 100;

/** The view in a hash. A view written for another state is ignored: its places do not exist here. */
export function parseBrowseHash(hash: string, state: string): BrowseView {
  const at = hash.indexOf("?");
  if (!hash.startsWith(BROWSE_BASE) || at < 0) return {};
  const p = new URLSearchParams(hash.slice(at + 1));
  const st = p.get("st");
  if (st && st !== state) return {};
  const text = (k: string) => p.get(k)?.slice(0, MAX) || undefined;
  const page = Number(p.get("page"));
  const out: BrowseView = {};
  const election = text("election"), district = text("district"), mandal = text("mandal"), q = text("q");
  if (election) out.election = election;
  if (district) out.district = district;
  if (mandal) out.mandal = mandal;
  if (q) out.q = q;
  if (Number.isInteger(page) && page > 1) out.page = page;
  return out;
}

export function browseHash(v: BrowseView, state: string): string {
  const p = new URLSearchParams();
  if (v.election) p.set("election", v.election);
  if (v.district) p.set("district", v.district);
  if (v.mandal) p.set("mandal", v.mandal);
  if (v.q) p.set("q", v.q);
  if (v.page && v.page > 1) p.set("page", String(v.page));
  if (![...p.keys()].length) return BROWSE_BASE;
  p.set("st", state);
  return `${BROWSE_BASE}?${p.toString()}`;
}
