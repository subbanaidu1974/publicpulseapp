import { call } from "./civic";

/** Client for the election commission officer board (GET/PATCH/POST /api/v1/civic/eci/..., server/civic/eci). */
export interface EciStream { id: "central" | "state" | "budget" | "schedule"; title_en: string; owner: string | null; status: string; progress: number; updated_at: string; requirements_open: number; requirements_done: number }
export interface EciOverview { streams: EciStream[]; budget: { planned_inr: number; spent_inr: number; lines: number }; next_dates: EciSchedule[]; counts: { schedule: number } }
export interface EciRequirement { id: string; scope: "central" | "state"; state: string | null; title: string; detail: string | null; status: string; stream_id: string }
export interface EciBudget { id: string; scope: "central" | "state"; state: string | null; label: string; planned_inr: number; spent_inr: number; note: string | null }
export interface EciSchedule { id: string; state: string; election: string; phase: string; on_date: string; status: string; source_url: string | null }
export interface EciLog { seq: number; at: string; note: string }
export interface EciContest { state: string; type: string; year: number; label: string; seats: number; candidates: number; avgTurnoutPct: number | null; topParties: { party: string; seats: number }[] }
export interface EciHistory { contests: EciContest[]; note: string; ward_level: { loaded: boolean; reason: string; pending_approval: string[] } }

const enc = encodeURIComponent;
export const eciApi = {
  overview: () => call<EciOverview>("/eci/overview", { fresh: true }),
  updateStream: (id: string, body: { owner?: string; status?: string; progress?: number; note?: string }) => call<EciStream>(`/eci/streams/${enc(id)}`, { method: "PATCH", body }),
  log: (id: string) => call<{ items: EciLog[] }>(`/eci/streams/${enc(id)}/log`, { fresh: true }).then((d) => d.items),
  requirements: () => call<{ items: EciRequirement[] }>("/eci/requirements", { fresh: true }).then((d) => d.items),
  addRequirement: (body: { scope: string; state?: string; title: string; detail?: string }) => call<{ id: string }>("/eci/requirements", { method: "POST", body }),
  setRequirement: (id: string, status: string) => call<unknown>(`/eci/requirements/${enc(id)}`, { method: "PATCH", body: { status } }),
  budget: () => call<{ items: EciBudget[] }>("/eci/budget", { fresh: true }).then((d) => d.items),
  addBudget: (body: { scope: string; state?: string; label: string; planned_inr: number }) => call<{ id: string }>("/eci/budget", { method: "POST", body }),
  setSpent: (id: string, spent_inr: number) => call<unknown>(`/eci/budget/${enc(id)}`, { method: "PATCH", body: { spent_inr } }),
  schedule: () => call<{ items: EciSchedule[] }>("/eci/schedule", { fresh: true }).then((d) => d.items),
  addSchedule: (body: { state: string; election: string; phase: string; on_date: string; source_url?: string }) => call<{ id: string }>("/eci/schedule", { method: "POST", body }),
  setSchedule: (id: string, status: string) => call<unknown>(`/eci/schedule/${enc(id)}`, { method: "PATCH", body: { status } }),
  history: () => call<EciHistory>("/eci/history", { fresh: true }),
};
