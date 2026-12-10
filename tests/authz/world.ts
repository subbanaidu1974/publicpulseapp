/**
 * Real items for the probes: several routes look the item up before they look at the role, so a made-up id would answer 404 to anyone and prove
 * nothing. With these, a person without the role gets a true 403. Everything here is invented test data in the test database.
 */
import { randomUUID } from "node:crypto";
import { getDb, grantRoleAsync } from "../../server/civic/core";
import type { RoleName } from "../../server/civic/core";
import { loadDemoGeoAsync } from "../../server/civic/geo/service";
import { requestDeletion } from "../../server/civic/assisted/controls";
import { createPair, recordIssue } from "../../server/civic/assisted/service";
import { draft } from "../civic/consultations/helpers";
import { mkPerson } from "../civic/notify/helpers";
import { send } from "./probe";

export const VILLAGE = "DEMO-V-KLR";

export async function holder(...roles: RoleName[]): Promise<{ id: string; token: string }> {
  const p = await mkPerson({ unit: VILLAGE });
  for (const r of roles) await grantRoleAsync("system", p.id, r, r === "politician" ? "DEMO-C-TNL" : null, r === "officer" ? "Agriculture" : null);
  return p;
}

export interface World { issueId: string; pairId: string; recordId: string; deleteRequestId: string; consultationId: string; recheckTaskId: string }

export async function buildWorld(base: string): Promise<World> {
  await loadDemoGeoAsync();
  const reporter = await holder();
  const issue = await send(base, "POST", "/api/v1/civic/issues", { token: reporter.token, body: { category: "water", village_lgd: VILLAGE, description_en: "No drinking water supply in the lane" } });
  if (issue.status !== 201) throw new Error("issue fixture failed: " + issue.text);

  const coordinator = await holder("assist_coordinator"), a = await holder("volunteer"), b = await holder("volunteer");
  const pair = await createPair(coordinator.id, { village_lgd: VILLAGE, member_a: a.id, member_b: b.id, label: "probe pair" });
  const ticks = { adult: true, explained: true, willing_self: true, deletion_known: true };
  const record = await recordIssue(a.id, b.id, { category: "water", description_en: "The hand pump near the school needs repair", adult_attested: true, consent_a: ticks, consent_b: ticks });
  const del = await requestDeletion(coordinator.id, record.id, "the person lost the paper receipt");

  const officer = await holder("officer");
  const consultation = await send(base, "POST", "/api/v1/civic/consultations", { token: officer.token, body: draft({ opens_at: new Date(Date.now() - 3_600_000).toISOString(), closes_at: new Date(Date.now() + 20 * 86_400_000).toISOString() }) });
  if (consultation.status !== 201) throw new Error("consultation fixture failed: " + consultation.text);

  // Published, so that the staff routes get as far as their role check (a draft is hidden with 404 from everyone but its staff).
  const at = "/api/v1/civic/consultations/" + String(consultation.json.id);
  const step = async (path: string, token: string, body?: unknown) => { const r = await send(base, "POST", at + path, { token, body }); if (r.status !== 200) throw new Error(`consultation ${path} failed: ${r.text}`); };
  await step("/submit", officer.token);
  for (let i = 0; i < 2; i++) await step("/panel/review", (await holder("admin")).token, { decision: "approve", notes: "plain language ok" });
  await step("/publish", officer.token);

  const recheckTaskId = randomUUID(), now = new Date(), due = new Date(now.getTime() + 86_400_000);
  getDb().prepare("INSERT INTO enrolment_rechecks (id, enrolment_id, status, created_at, due_at) VALUES (?,?,'open',?,?)").run(recheckTaskId, "probe-enrolment", now.toISOString(), due.toISOString());

  return { issueId: String(issue.json.id), pairId: pair.id, recordId: record.id, deleteRequestId: del.id, consultationId: String(consultation.json.id), recheckTaskId };
}

export interface Probe { params?: Record<string, string>; body?: unknown; headers?: () => Record<string, string> | Promise<Record<string, string>> }

/** What a route needs so that the only thing wrong with a request is the caller's role. */
export function inputsFor(key: string, w: World): Probe {
  const path = key.split(" ")[1].replace("/api/v1/civic", "");
  const issue = { id: w.issueId };
  const special: Record<string, Probe> = {
    "POST /api/v1/civic/identity/volunteer/enrol": { body: { phone: "+919876500001" } },
    "POST /api/v1/civic/identity/volunteer/rechecks/:id/result": { params: { id: w.recheckTaskId }, body: { outcome: "confirmed" } },
    "POST /api/v1/civic/assisted/records": { headers: async () => ({ "x-assist-partner-authorization": "Bearer " + (await holder()).token }) },
    "POST /api/v1/civic/assisted/pairs": { body: { village_lgd: VILLAGE } },
    "POST /api/v1/civic/assisted/rechecks/:id": { params: { id: w.recordId }, body: { outcome: "confirmed" } },
    "POST /api/v1/civic/assisted/areas/:lgd/suspend": { params: { lgd: VILLAGE }, body: { reason: "probe reason" } },
    "POST /api/v1/civic/assisted/areas/:lgd/resume": { params: { lgd: VILLAGE }, body: { reason: "probe reason" } },
    "POST /api/v1/civic/assisted/delete-requests": { body: { record_id: w.recordId, reason: "probe reason" } },
  };
  if (special[key]) return special[key];
  if (/^\/(issues|representatives\/issues)\/:id/.test(path)) return { params: issue };
  if (path.startsWith("/assisted/pairs/:id")) return { params: { id: w.pairId } };
  if (path.startsWith("/assisted/delete-requests/:id")) return { params: { id: w.deleteRequestId } };
  if (path.startsWith("/consultations/:id")) return { params: { id: w.consultationId } };
  return {};
}
