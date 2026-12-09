/**
 * Kill switch for assisted participation, under the same dual control as role changes (server/civic/admin): an admin with a TOTP code files a
 * request to disable (or to lift a disable); a DIFFERENT admin with their own TOTP code approves it; requests lapse after 72 hours; every step is
 * audited. The latest approved request decides the state (see ./config.ts killSwitchEngaged).
 */
import { auditAsync } from "../core";
import { issuesDb } from "../core/asyncBridge";
import { AssistedStore, type RequestRow as Row } from "../../data/repos/assisted";
import { actorPseudonym } from "../core/pseudonyms";
import { HttpError } from "../issues/service";
import { assistedState, killSwitchEngaged } from "./config";
import { alerts, applyPairReinstatement, decisionTime, fileRequest } from "./controls";
import "./store";

const store = () => new AssistedStore(issuesDb());
const err = (status: number, message: string, code: string) => new HttpError(status, message, { code });
const DECIDABLE = ["disable", "enable", "pair_reinstate"];

const view = (r: Row, me?: string) => ({ id: r.id, action: r.action, target: r.target ?? null, reason: r.reason, status: r.status, created_at: r.created_at, expires_at: r.expires_at, decided_at: r.decided_at, mine: me ? r.requested_by === actorPseudonym(me) : undefined });
const alertsFor = async (admin?: string) => (admin ? (await alerts(admin)).alerts : []);

export async function switchStatus(now = new Date(), admin?: string) {
  await store().expireRequests(now.toISOString());
  const s = await assistedState(now);
  const rows = await store().switchRequests();
  return { enabled: s.on, reason: s.reason, sunset_date: s.sunset, kill_switch_engaged: await killSwitchEngaged(), requests: rows, alerts: s.on || s.killed ? await alertsFor(admin) : [] };
}
export const switchView = (status: Awaited<ReturnType<typeof switchStatus>>, me: string) => ({ ...status, requests: status.requests.map((r) => view(r, me)) });

export async function requestSwitch(admin: string, actionIn: unknown, reasonIn: unknown, now = new Date()) {
  const action = String(actionIn);
  if (action !== "disable" && action !== "enable") throw err(400, "action must be disable or enable", "invalid_action");
  const reason = typeof reasonIn === "string" ? reasonIn.trim() : "";
  if (reason.length < 5 || reason.length > 300) throw err(400, "a reason of 5 to 300 characters is required", "reason_required");
  await store().expireRequests(now.toISOString());
  const killed = await killSwitchEngaged();
  if (action === "disable" && killed) throw err(409, "the kill switch is already engaged", "already_in_state");
  if (action === "enable" && !killed) throw err(409, "the kill switch is not engaged", "already_in_state");
  const filed = await fileRequest({ action, target: null, reason, requested_by: actorPseudonym(admin) }, now);
  if (!filed) throw err(409, "an identical request is already waiting for approval", "duplicate");
  await auditAsync(admin, "assisted.switch.request", `request:${filed.id}`, { action });
  return { id: filed.id, status: "pending", action, expires_at: filed.expires_at };
}

export async function decideSwitch(admin: string, id: string, approve: boolean, now = new Date()) {
  await store().expireRequests(now.toISOString());
  const r = await store().request(id, DECIDABLE);
  if (!r) throw err(404, "request not found", "not_found");
  if (r.status === "expired") throw err(410, "request expired", "request_expired");
  if (r.status !== "pending") throw err(409, `request already ${r.status}`, "already_decided");
  if (approve && r.requested_by === actorPseudonym(admin)) {
    await auditAsync(admin, "assisted.switch.self_approval_refused", `request:${id}`, {});
    throw err(403, "a different admin must approve this request", "dual_control");
  }
  const refused = await issuesDb().tx(async (tx): Promise<HttpError | null> => {
    const s = new AssistedStore(tx);
    if ((await s.request(id, DECIDABLE, true))?.status !== "pending") return err(409, "request already decided", "already_decided");
    if (approve && r.action === "pair_reinstate" && r.target) { const no = await applyPairReinstatement(tx, r.target, now); if (no) return no; }
    const at = r.action === "pair_reinstate" ? now.toISOString() : await decisionTime(tx, ["disable", "enable"], null, now);
    await s.decideRequest(id, approve ? "approved" : "rejected", actorPseudonym(admin), at);
    return null;
  });
  if (refused) throw refused;
  await auditAsync(admin, approve ? "assisted.switch.approve" : "assisted.switch.reject", `request:${id}`, { action: r.action, ...(r.target ? { target: r.target } : {}) });
  return { id, status: approve ? "approved" : "rejected", enabled: (await assistedState(now)).on };
}
