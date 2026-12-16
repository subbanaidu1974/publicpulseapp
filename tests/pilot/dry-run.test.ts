/**
 * SIMULATED pilot dry run (S-182 parent stays blocked; this is not a pilot and not gate row 3 evidence).
 * Every participant is SYNTHETIC: invented numbers in the reserved fake range, invented strata, invented survey answers.
 * Flow: pilot limits on (3 mandals, an invitation file of keyed hashes) -> sign-up through the real identity routes (the uninvited are refused) ->
 * one survey answered through the blind-credential flow -> aggregate counts -> the same analyse() that `npm run pilot:skew` runs.
 * Regenerate the report file with PILOT_DRYRUN_WRITE=1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { getKeys } from "../../server/civic/core";
import { identityDb } from "../../server/civic/core/asyncBridge";
import { identityRouter } from "../../server/civic/identity/routes";
import { analyse, formatSkew, type PilotInput } from "../../scripts/pilot-skew";
import { stopResponseTimer, setBatching, flushResponsesAsync, responseCounts } from "../../server/civic/surveys/responses";
import { GOOD_ANSWERS, call as scall, freshWorld, getCredential, mkSurvey, serve, useSurveys } from "../civic/surveys/helpers";

const ROOT = path.resolve(__dirname, "..", "..");
export const REPORT = "docs/gate/evidence/SIMULATED-pilot-dry-run-report.md";
const ENV = ["PILOT_LIMITS_ENABLED", "PILOT_MANDALS", "PILOT_INVITES_FILE", "CIVIC_EXPOSE_DEV_OTP", "CIVIC_SURVEY_MIN_ACCOUNT_DAYS", "CIVIC_OTP_IP_LIMIT", "CIVIC_OTP_NET_LIMIT", "CIVIC_SURVEY_RESPOND_PER_MIN"];
const keep: Record<string, string | undefined> = {};
let idServer: Server, idBase = "", svServer: Server, svBase = "", dir = "";

beforeAll(async () => {
  for (const k of ENV) keep[k] = process.env[k];
  Object.assign(process.env, { CIVIC_EXPOSE_DEV_OTP: "1", CIVIC_SURVEY_MIN_ACCOUNT_DAYS: "0", CIVIC_OTP_IP_LIMIT: "100000", CIVIC_OTP_NET_LIMIT: "100000", CIVIC_SURVEY_RESPOND_PER_MIN: "100000" });
  await freshWorld();
  const app = express(); app.use("/identity", identityRouter);
  await new Promise<void>((r) => { idServer = app.listen(0, "127.0.0.1", () => r()); });
  idBase = `http://127.0.0.1:${(idServer.address() as AddressInfo).port}/identity`;
  const s = await serve(); svServer = s.s; svBase = s.base;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dryrun-"));
});
afterAll(() => { idServer.close(); svServer.close(); stopResponseTimer(); setBatching(null); fs.rmSync(dir, { recursive: true, force: true }); for (const k of ENV) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });
afterEach(() => undefined);

interface P { phone: string; mandal: string; gender: string; age: string; own: string; sim: string; responds: boolean }
/** 48 SYNTHETIC invited people in the three pilot mandals, 6 invited in a mandal outside the pilot, 4 never invited. Numbers 9100000xxx are invented. */
function cohort(run: number): { invited: P[]; outside: P[]; uninvited: string[] } {
  const mandals = ["Pilot-Mandal-A", "Pilot-Mandal-B", "Pilot-Mandal-C"];
  const invited: P[] = Array.from({ length: 48 }, (_, i) => {
    const gender = i % 2 === 0 ? "male" : "female", age = ["18-29", "30-49", "50-64", "65+"][i % 4], own = i % 3 === 0 ? "shared phone" : "own phone", sim = i % 3 === 0 ? "shared SIM" : "single adult SIM";
    // invented response pattern: women and shared phones respond less often
    const responds = gender === "male" ? i % 4 !== 1 : own === "own phone" ? i % 3 === 1 : i % 6 === 0;
    return { phone: `+91910${String(run * 10000 + 1000 + i).padStart(7, "0")}`, mandal: mandals[i % 3], gender, age, own, sim, responds };
  });
  const outside: P[] = Array.from({ length: 6 }, (_, i) => ({ phone: `+91910${String(run * 10000 + 2000 + i).padStart(7, "0")}`, mandal: "Other-Mandal-Z", gender: "male", age: "30-49", own: "own phone", sim: "single adult SIM", responds: false }));
  return { invited, outside, uninvited: Array.from({ length: 4 }, (_, i) => `+91910${String(run * 10000 + 3000 + i).padStart(7, "0")}`) };
}
async function post(p: string, body: unknown) {
  const r = await fetch(idBase + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, any> };
}

let runs = 0;
export async function runDryRun() {
  const { invited, outside, uninvited } = cohort(++runs); // fresh invented numbers each run: the per-number request caps are not reset by a new world
  const file = path.join(dir, "invites.txt");
  fs.writeFileSync(file, [...invited, ...outside].map((p) => `${getKeys().hmac("phone", p.phone)} ${p.mandal}`).join("\n") + "\n");
  Object.assign(process.env, { PILOT_LIMITS_ENABLED: "1", PILOT_MANDALS: "Pilot-Mandal-A, Pilot-Mandal-B, Pilot-Mandal-C", PILOT_INVITES_FILE: file });
  const refused = { outside: 0, uninvited: 0 };
  for (const p of outside) if ((await post("/signup/request", { phone: p.phone })).status === 403) refused.outside++;
  for (const phone of uninvited) if ((await post("/signup/request", { phone })).status === 403) refused.uninvited++;
  const survey = mkSurvey(); useSurveys(survey);
  const signed: { p: P; id: string; token: string }[] = [];
  for (const p of invited) {
    const rq = await post("/signup/request", { phone: p.phone });
    if (rq.status !== 200) continue;
    const v = await post("/signup/verify", { phone: p.phone, otp: rq.json.dev_otp, pin: "482915" });
    if (v.status !== 201) continue;
    await identityDb().run("UPDATE persons SET tier = 'T1', residence_unit = 'DEMO-V-KLR', created_at = ?, eligible_from = ? WHERE id = ?", ["2026-04-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z", v.json.person.id]);
    signed.push({ p, id: v.json.person.id, token: v.json.token });
  }
  let responded = 0;
  const did = new Set<string>();
  for (const s of signed.filter((x) => x.p.responds)) {
    const c = await getCredential(svBase, { id: s.id, token: s.token }, survey.id);
    if (!c.redeem) continue;
    const r = await scall(svBase, "POST", `/${survey.id}/respond`, { body: { ...c.redeem, answers: GOOD_ANSWERS, strata: { age_band: "25-34", gender: "F", mandal: "DEMO-M-KLP" } } });
    if (r.status === 201) { responded++; did.add(s.id); }
  }
  await flushResponsesAsync();
  const stored = await responseCounts(survey.id);
  const dims: [PilotInput["strata"][number]["dimension"], (p: P) => string][] = [["gender", (p) => p.gender], ["age_band", (p) => p.age], ["phone_ownership", (p) => p.own], ["shared_sim", (p) => p.sim]];
  const strata: PilotInput["strata"] = [];
  for (const [dimension, f] of dims) for (const k of [...new Set(signed.map((s) => f(s.p)))].sort()) {
    const group = signed.filter((s) => f(s.p) === k);
    strata.push({ dimension, stratum: k, invited: group.length, responded: group.filter((s) => did.has(s.id)).length });
  }
  const input: PilotInput = { area: "SIMULATED three-mandal pilot (invented participants)", strata };
  const report = analyse(input, { minCell: 5 });
  return { signedUp: signed.length, invitedCount: invited.length, refused, responded, stored, report, text: formatSkew(report) };
}

function body(r: Awaited<ReturnType<typeof runDryRun>>): string {
  return [
    "# SIMULATED pilot dry run: synthetic participants, not a real pilot",
    "",
    "**This report is SIMULATED. Every participant, phone number, mandal name, stratum and answer in it was invented by a test (`tests/pilot/dry-run.test.ts`). It says nothing about any real mandal or person. It is NOT evidence for release gate row 3 and must never be filed under `docs/gate/03/`. Gate rows stay unticked.**",
    "",
    "## What was run",
    "1. Pilot limits switched on (`PILOT_LIMITS_ENABLED=1`) with 3 named mandals and an invitation file of keyed hashes (S-308).",
    `2. ${r.invitedCount} invited SYNTHETIC people signed up through the real sign-up routes: ${r.signedUp} succeeded.`,
    `3. Refused as the pilot rules say: ${r.refused.outside} invited people in a mandal outside the pilot, ${r.refused.uninvited} people with no invitation.`,
    `4. One SYNTHETIC survey was answered through the blind-credential flow: ${r.responded} answers sent, ${r.stored.app} stored.`,
    "5. The invited and responded counts per stratum went through the same analysis as `npm run pilot:skew` (minimum cell size set to 5 because the cohort is small; the tool default is 30).",
    "",
    "## Skew report (SIMULATED)",
    "",
    "```",
    r.text.trim(),
    "```",
    "",
    "## What this does and does not show",
    "* It shows that the sign-up limits, the survey flow and the skew tool work together on invented data.",
    "* It does not show anything about response rates, skew or representativeness of any real population. The response pattern was written into the test.",
    "* The real dry run needs a real pilot (S-182 stays blocked) and its aggregate counts supplied by a human.",
    "",
  ].join("\r\n");
}

describe("SIMULATED pilot dry run", () => {
  it("@E2E-612 invented participants sign up under the pilot limits, answer one survey, and the skew analysis runs", async () => {
    const r = await runDryRun();
    expect(r.signedUp).toBe(48);
    expect(r.refused).toEqual({ outside: 6, uninvited: 4 });
    expect(r.responded).toBeGreaterThan(10);
    expect(r.stored.app).toBe(r.responded);
    expect(r.report.dimensions.map((d) => d.dimension)).toEqual(["gender", "age_band", "phone_ownership", "shared_sim"]);
    const g = r.report.dimensions.find((d) => d.dimension === "gender")!;
    expect(g.strata.find((s) => s.stratum === "female")!.rate).toBeLessThan(g.strata.find((s) => s.stratum === "male")!.rate!);
    const text = body(r);
    if (process.env.PILOT_DRYRUN_WRITE === "1") fs.writeFileSync(path.join(ROOT, REPORT), text.replace(/^(# [^\r\n]*\r\n)/, `$1\r\nGenerated at repository commit \`${execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim()}\` (the commit before the one that saved this file).\r\n`));
    expect(text).toMatch(/^# SIMULATED/);
  });

  it("@E2E-613 the saved report is headed SIMULATED, has SIMULATED in its file name, is current, and is not filed as gate row 3 evidence", async () => {
    expect(path.basename(REPORT)).toMatch(/SIMULATED/);
    const saved = fs.readFileSync(path.join(ROOT, REPORT), "utf8");
    expect(saved.split(/\r?\n/)[0]).toMatch(/^# SIMULATED/);
    expect(saved).toMatch(/NOT evidence for release gate row 3/);
    const strip = (s: string) => s.replace(/\r\n/g, "\n").replace(/Generated at repository commit[^\n]*\n/, "").replace(/\n{3,}/g, "\n\n");
    expect(strip(saved), "the report is stale: rerun with PILOT_DRYRUN_WRITE=1").toBe(strip(body(await runDryRun())));
    const row3 = path.join(ROOT, "docs/gate/03/evidence");
    if (fs.existsSync(row3)) for (const f of fs.readdirSync(row3)) expect(f).not.toMatch(/SIMULATED/i);
    const readme = fs.readFileSync(path.join(ROOT, "docs/gate/03/README.md"), "utf8");
    expect(readme).not.toMatch(/SIMULATED-pilot-dry-run/);
  });
});
