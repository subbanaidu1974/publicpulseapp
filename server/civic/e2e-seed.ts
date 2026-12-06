/**
 * Test-only seeding for Playwright (never mounted in production). Mounted by server/civic/index.ts only when
 * NODE_ENV !== "production" AND CIVIC_E2E_SEED=1 (playwright.config.ts sets it for its own web server).
 *
 *   POST /api/v1/civic/e2e/person  { roles?: [{ role, jurisdiction?, department? }], label? }
 *     -> 201 { person_id, token }   a fresh person with a session and the requested core roles (granted by "system").
 *   Optional extras for the Pulse Survey specs: roles[].department (party code for politician, nominating organisation for survey_panel,
 *   department for officer); residence_unit (an LGD village code: makes an eligible T1 respondent); backdate_days (account age, so the
 *   waiting period has passed).
 *
 * Roles are real core roles (same table the admin console and the issues service read), so the consoles under test
 * go through the real authorisation path. There is deliberately no way to read anything back.
 */
import express, { Router } from "express";
import crypto from "node:crypto";
import { ROLE_NAMES, createSessionAsync, getKeys, grantRoleAsync, type RoleName } from "./core";
import { identityDb } from "./core/asyncBridge";
import { CoreStore } from "../data/repos/core";
import { asyncRoute } from "../data/http";
import { createPersonAsync } from "./identity/service";
import * as notify from "./notify/service";

export const e2eSeedEnabled = (): boolean => process.env.NODE_ENV !== "production" && process.env.CIVIC_ENV !== "production" && process.env.CIVIC_E2E_SEED === "1";

export function createE2eSeedRouter(): Router {
  const r = Router();
  r.use(express.json({ limit: "4kb" }));
  r.post("/person", asyncRoute(async (req, res) => {
    if (!e2eSeedEnabled()) return void res.status(404).json({ error: "not found" });
    const roles = Array.isArray(req.body?.roles) ? (req.body.roles as { role?: string; jurisdiction?: string; department?: string }[]) : [];
    for (const x of roles) if (!x || !ROLE_NAMES.includes(x.role as RoleName)) return void res.status(400).json({ error: "unknown role" });
    const phone = "+9199" + String(crypto.randomInt(0, 100_000_000)).padStart(8, "0");
    const p = await createPersonAsync({ phone, pin: "4821", label: typeof req.body?.label === "string" ? req.body.label.slice(0, 40) : "e2e", consentVersion: "v1" });
    for (const x of roles) await grantRoleAsync("system", p.id, x.role as RoleName, x.jurisdiction ?? null, x.department ?? null);
    const unit = typeof req.body?.residence_unit === "string" ? req.body.residence_unit.slice(0, 64) : "";
    const back = Math.min(3650, Math.max(0, Math.floor(Number(req.body?.backdate_days)) || 0));
    const core = new CoreStore(identityDb());
    if (unit) await core.declareResidence(p.id, getKeys().encrypt("residence", "e2e village"), unit, new Date().toISOString());
    if (back) { const at = new Date(Date.now() - back * 86_400_000).toISOString(); await core.backdate(p.id, at, at); }
    res.status(201).json({ person_id: p.id, phone: phone.slice(3), pin: "4821", token: await createSessionAsync(p.id, { label: "e2e" }) }); // phone (10 digits) and PIN let a spec sign a second assistant in through the UI
  }));
  // Notifications (S-37): a verified sender organisation and a bound sender, made through the real service functions (two seeded admin ids
  // satisfy dual control). POST /notify/org {name?, kind?} -> {org_id, name}; POST /notify/sender {org_id, person_id, role?} -> {sender_id}.
  r.post("/notify/org", async (req, res) => {
    if (!e2eSeedEnabled()) return void res.status(404).json({ error: "not found" });
    try {
      const name = typeof req.body?.name === "string" && req.body.name.trim().length >= 3 ? req.body.name.trim().slice(0, 100) : "E2E Department " + crypto.randomBytes(3).toString("hex");
      const kind = req.body?.kind === "eci_liaison" ? "eci_liaison" : "department";
      const { id } = await notify.requestOrg("e2e-seed-admin-a", { name, kind, letter_ref: "E2E/" + crypto.randomBytes(3).toString("hex"), email_domain: "e2e.gov.in", contact: "e2e@e2e.gov.in" });
      await notify.decideOrg("e2e-seed-admin-b", id, true);
      res.status(201).json({ org_id: id, name });
    } catch (e) { res.status(400).json({ error: String((e as Error).message) }); }
  });
  r.post("/notify/sender", async (req, res) => {
    if (!e2eSeedEnabled()) return void res.status(404).json({ error: "not found" });
    try {
      const { id } = await notify.requestSender("e2e-seed-admin-a", { org_id: String(req.body?.org_id ?? ""), person_id: String(req.body?.person_id ?? ""), role: typeof req.body?.role === "string" ? req.body.role : "department_sender" });
      await notify.decideSender("e2e-seed-admin-b", id, true);
      res.status(201).json({ sender_id: id });
    } catch (e) { res.status(400).json({ error: String((e as Error).message) }); }
  });
  return r;
}
