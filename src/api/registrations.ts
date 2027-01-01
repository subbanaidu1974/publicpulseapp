import { call } from "./civic";

/** Registration statistics for admins. Counts by area only. */
export interface RegistrationArea { code: string; name_en: string; name_te: string | null; count: number; last_30_days: number }
export interface RegistrationStats {
  as_of: string;
  state: "AP" | "TG";
  level: "district" | "mandal" | "village";
  parent: { code: string; level: string; name_en: string; name_te: string | null } | null;
  totals: { registered: number; located: number; no_location: number; in_state: number; last_7_days: number; last_30_days: number };
  by_tier: Record<string, number>;
  by_state: { AP: number; TG: number; other: number };
  by_role: Record<string, number>;
  daily: { date: string; count: number }[];
  areas: RegistrationArea[];
}
export const registrationsApi = {
  stats: (state: "AP" | "TG", parent: string | null) => call<RegistrationStats>(`/admin/registrations?state=${state}${parent ? `&parent=${encodeURIComponent(parent)}` : ""}`, { fresh: true }),
};
