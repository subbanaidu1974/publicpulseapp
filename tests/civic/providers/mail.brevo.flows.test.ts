/**
 * Officer confirmation and notification e-mails through the real Brevo adapter with a stubbed fetch (S-179). SIMULATED: nothing is sent.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { confirmEmail, sendEmailConfirmation } from "../../../server/civic/officers";
import { OfficerApplications } from "../../../server/data/repos/officerApplications";
import { createEmailPerson } from "../../../server/civic/identity/email";
import { getKeys } from "../../../server/civic/core";
import { identityDb } from "../../../server/civic/core/asyncBridge";
import * as d from "../../../server/civic/notify/delivery";
import * as svc from "../../../server/civic/notify/service";
import { BrevoMailProvider } from "../../../server/civic/providers/mailbrevo";
import { setMailProvider } from "../../../server/civic/providers/mail";
import type { FetchLike } from "../../../server/civic/providers/util";
import { MSG, assertFor, freshWorld, mkOrg, mkPerson, mkSender, opt, sendFull } from "../notify/helpers";

let bodies: { to: { email: string }[]; subject: string; textContent: string }[];
let status: number;
const stub: FetchLike = async (_url, init) => { if (status < 300) bodies.push(JSON.parse(init.body)); return { status, text: async () => "{}" }; };
const install = (dailyLimit = 300) => setMailProvider(new BrevoMailProvider({ apiKey: "test-key", senderEmail: "no-reply@example.test", fetchImpl: stub, dailyLimit }));

beforeEach(() => { freshWorld(); bodies = []; status = 201; install(); });
afterEach(() => { setMailProvider(null); delete process.env.CIVIC_MAIL_CODE_RESERVE; });

const ADDRESS = "a.officer@ap.gov.in";
async function application(): Promise<{ person: string; app: string }> {
  const person = (await mkPerson()).id, app = randomUUID();
  await new OfficerApplications(identityDb()).insert({
    id: app, person_id: person, details_enc: getKeys().encrypt("people_contact", JSON.stringify({ full_name: "A. Sample Officer", email: ADDRESS })), email_domain: "ap.gov.in",
    department: "Rural Water Supply", designation: "", jurisdiction: "", letter_ref: "media:none", at: new Date().toISOString(),
  });
  return { person, app };
}
const sends = async (app: string) => (await new OfficerApplications(identityDb()).get(app))!.email_sends;
const mailedCode = () => /code is (\d{6})/.exec(bodies.at(-1)!.textContent)![1];
const later = (s: number) => new Date(Date.now() + s * 1000);

describe("officer confirmation e-mail through the Brevo adapter (SIMULATED)", () => {
  it("sends to the official address and the mailed code confirms", async () => {
    const { person, app } = await application();
    await sendEmailConfirmation(person, app);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].to).toEqual([{ email: ADDRESS }]);
    expect(await confirmEmail(person, app, mailedCode())).toMatchObject({ email_confirmed: true });
  });

  it("two resends at once send one mail, and its code is the one that works", async () => {
    const { person, app } = await application();
    const results = await Promise.allSettled([sendEmailConfirmation(person, app), sendEmailConfirmation(person, app)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    expect(await sends(app)).toBe(1);
    expect(await confirmEmail(person, app, mailedCode())).toMatchObject({ email_confirmed: true });
  });

  it("with the day's limit spent it answers 429 and uses none of the applicant's sends", async () => {
    install(0);
    const { person, app } = await application();
    for (let i = 0; i < 7; i++) await expect(sendEmailConfirmation(person, app, later(i * 120))).rejects.toMatchObject({ status: 429, extra: { code: "email_capacity" } });
    expect(await sends(app)).toBe(0);
    install();
    await sendEmailConfirmation(person, app, later(1000));
    expect(bodies).toHaveLength(1);
  });

  it("Brevo's own 429 is not counted and keeps the resend wait; another refusal is a failed send", async () => {
    const { person, app } = await application();
    status = 429;
    await expect(sendEmailConfirmation(person, app)).rejects.toMatchObject({ status: 429, extra: { code: "email_capacity" } });
    expect(await sends(app)).toBe(0);
    await expect(sendEmailConfirmation(person, app)).rejects.toMatchObject({ extra: { code: "email_resend_wait" } });
    status = 400;
    await expect(sendEmailConfirmation(person, app, later(120))).rejects.toMatchObject({ status: 502, extra: { code: "email_delivery_failed" } });
    expect(await sends(app)).toBe(1);
  });
});

describe("notification e-mail through the Brevo adapter (SIMULATED)", () => {
  const setup = async () => { const org = await mkOrg(); return { a: await mkSender(org), b: await mkSender(org), c: await mkSender(org) }; };
  async function reader(addr: string): Promise<string> {
    const p = await createEmailPerson({ email: addr, pin: "739104", consentVersion: "t" });
    await identityDb().run("UPDATE persons SET residence_unit = 'U1' WHERE id = ?", [p.id]);
    await opt(p.id, "service"); await d.updatePrefs(p.id, { email_ok: true, language: "en" });
    return p.id;
  }
  const emailStatus = async (id: string) => (await identityDb().get<{ email_status: string | null }>("SELECT email_status FROM notify_inbox WHERE person_id = ?", [id]))!.email_status;
  async function emergency(s: Awaited<ReturnType<typeof setup>>) {
    const m = await svc.createMessage(s.a.id, { ...MSG, category: "emergency", declaration: { accepted: true, reason: "Emergency notice for public safety" }, text_en: "Flood warning. Move to higher ground." });
    for (const x of [s.b, s.c]) await svc.approveMessage(x.id, m.id as string, await assertFor(x, m.id as string, "approve"));
    await svc.sendMessage(s.a.id, m.id as string, await assertFor(s.a, m.id as string, "send"));
  }

  it("sends Brevo's body to the person's address", async () => {
    const s = await setup(), id = await reader("reader@gmail.com");
    await sendFull(s.a, s.b);
    expect(await emailStatus(id)).toBe("sent");
    expect(bodies[0].to).toEqual([{ email: "reader@gmail.com" }]);
    expect(bodies[0].subject.startsWith("People Pulse: ")).toBe(true);
    expect(bodies[0].textContent).toContain("Do not reply");
  });

  it("a refused send is recorded as failed and the inbox entry stays", async () => {
    const s = await setup(), id = await reader("refused@gmail.com");
    status = 429;
    await sendFull(s.a, s.b);
    expect(await emailStatus(id)).toBe("failed");
  });

  it("CIVIC_MAIL_CODE_RESERVE keeps the last sends for codes", async () => {
    install(5); process.env.CIVIC_MAIL_CODE_RESERVE = "5";
    const s = await setup(), id = await reader("held@gmail.com");
    await sendFull(s.a, s.b);
    expect(await emailStatus(id)).toBe("failed:reserved_for_codes");
    expect(bodies).toHaveLength(0);
    const { person, app } = await application();
    await sendEmailConfirmation(person, app);
    expect(bodies).toHaveLength(1);
  });

  it("an emergency goes out even inside the reserve", async () => {
    install(5); process.env.CIVIC_MAIL_CODE_RESERVE = "5";
    const s = await setup(), id = await reader("urgent@gmail.com");
    await emergency(s);
    expect(await emailStatus(id)).toBe("sent");
  });
});
