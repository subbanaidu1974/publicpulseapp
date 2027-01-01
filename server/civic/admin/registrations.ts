/**
 * Registration statistics for the admin map: counts of accounts by area of declared residence.
 * Aggregates only. No id, label, phone, e-mail or residence text leaves this module, and the residence text is never decrypted.
 */
import { unitIndexAsync, type Unit } from "../geo/service";

export interface RegistrationRow { residence_unit: string | null; tier: string; created_at: string }
export interface Area { code: string; name_en: string; name_te: string | null; count: number; last_30_days: number }

const DAY = 86_400_000;
const STATE_NAMES = { AP: "Andhra Pradesh", TG: "Telangana" } as const;
export type StateCode = keyof typeof STATE_NAMES;

export async function registrationStats(rows: RegistrationRow[], roles: { role: string; people: number }[], q: { state: StateCode; parent: string | null }, now = new Date()) {
  const since = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const d7 = since(7), d30 = since(30);
  const units = await unitIndexAsync(now);
  const parent = (q.parent ? units.get(q.parent) : null) ?? null;
  const level = parent?.level === "mandal" ? "village" : parent?.level === "district" ? "mandal" : "district";

  const chains = new Map<string, Unit[]>();
  for (const code of new Set(rows.map((r) => r.residence_unit).filter((c): c is string => !!c))) {
    const chain: Unit[] = [];
    for (let u = units.get(code); u && chain.length < 8; u = u.parent ? units.get(u.parent) : undefined) chain.push(u);
    chains.set(code, chain);
  }

  const totals = { registered: rows.length, located: 0, no_location: 0, in_state: 0, last_7_days: 0, last_30_days: 0 };
  const by_tier: Record<string, number> = { T0: 0, T1: 0, T2: 0 };
  const by_state: Record<string, number> = { AP: 0, TG: 0, other: 0 };
  const daily = new Map<string, number>();
  for (let i = 29; i >= 0; i--) daily.set(since(i).slice(0, 10), 0);
  const areas = new Map<string, Area>();

  for (const r of rows) {
    by_tier[r.tier] = (by_tier[r.tier] ?? 0) + 1;
    if (r.created_at >= d7) totals.last_7_days++;
    if (r.created_at >= d30) totals.last_30_days++;
    const day = r.created_at.slice(0, 10);
    if (daily.has(day)) daily.set(day, daily.get(day)! + 1);
    const chain = r.residence_unit ? chains.get(r.residence_unit) ?? [] : [];
    if (chain.length === 0) { totals.no_location++; continue; }
    totals.located++;
    const stateName = chain.find((u) => u.level === "state")?.name_en;
    const st = (Object.keys(STATE_NAMES) as StateCode[]).find((k) => STATE_NAMES[k] === stateName);
    by_state[st ?? "other"]++;
    if (st !== q.state) continue;
    totals.in_state++;
    if (parent && !chain.some((u) => u.lgd === parent.lgd)) continue;
    const unit = chain.find((u) => u.level === level);
    if (!unit) continue;
    const a = areas.get(unit.lgd) ?? { code: unit.lgd, name_en: unit.name_en, name_te: unit.name_te, count: 0, last_30_days: 0 };
    a.count++;
    if (r.created_at >= d30) a.last_30_days++;
    areas.set(unit.lgd, a);
  }

  return {
    as_of: now.toISOString(),
    state: q.state,
    level,
    parent: parent ? { code: parent.lgd, level: parent.level, name_en: parent.name_en, name_te: parent.name_te } : null,
    totals,
    by_tier,
    by_state,
    by_role: Object.fromEntries(roles.map((r) => [r.role, Number(r.people)])),
    daily: [...daily].map(([date, count]) => ({ date, count })),
    areas: [...areas.values()].sort((a, b) => b.count - a.count || a.name_en.localeCompare(b.name_en)),
  };
}
