/**
 * The write journeys of each module (S-247): they give the write operations their request and response shapes. Every person, number, address and
 * text here is invented, on the test database. Outside parties are stand-ins that live in this process: the development SMS and mail outboxes, a
 * software security key, a break-glass key capability that returns a fixed string, an SMS receipt gateway that matches nothing, and a count-day
 * review item written into the temporary folder. A shape recorded through a stand-in shows the shape of OUR answer, not that a provider works.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSessionAsync, getDb, smsOutbox } from "../../server/civic/core";
import { base32Decode, totp } from "../../server/civic/admin/routes";
import { setBreakGlass } from "../../server/civic/admin/breakglass";
import { BreakGlass } from "../../server/civic/providers/breakglass";
import { setSmsGateway } from "../../server/civic/providers/sms";
import { webhookSignature } from "../../server/civic/channels/webhook";
import { importGeoAsync } from "../../server/civic/geo/service";
import { grantRoleAsync as grantIssueRole } from "../../server/civic/issues/service";
import { createPersonAsync } from "../../server/civic/identity/service";
import { runRecheckSampler } from "../../server/civic/identity/enrolment";
import { setNotifyClock, setWebAuthnConfig } from "../../server/civic/notify";
import * as client from "../../src/lib/blind";
import { draft } from "../civic/consultations/helpers";
import { runTranscodeQueue } from "../../server/media/transcode/queue";
import { FakeTranscoder } from "../../server/media/transcode/transcoder";
import { MSG,NOON, ORIGIN, codeHeaders, mkAdmin, mkOrg, mkPerson, mkSender, type Sender } from "../civic/notify/helpers";
import { holder, VILLAGE } from "../authz/world";
import type { Asker } from "./scenarios";

const C = "/api/v1/civic";
const I = `${C}/identity`;
const H = `${C}/households`;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const PIN = "482915", PIN2 = "739182";
let numbers = 0;
/** Invented numbers from a block no other fixture uses. */
const phone = () => `+91976${String(5_000_000 + ++numbers)}`;
const person = async (o: { phone?: string } = {}) => await createPersonAsync({ phone: o.phone ?? phone(), pin: PIN, consentVersion: "v1" });
const jpegBytes = () => {
  const seg = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0")), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(100, 0x11), Buffer.from([0xff, 0xd9])]);
};

export async function identityJourney(ask: Asker): Promise<void> {
  const number = phone();
  const code = await ask(`POST ${I}/signup/request`, { body: { phone: number } });
  const made = await ask(`POST ${I}/signup/verify`, { body: { phone: number, otp: String(code.json.dev_otp), pin: PIN, label: "Invented", consent_version: "v1" } });
  const id = String(made.json.person?.id), token = String(made.json.token);
  await ask(`POST ${I}/login`, { body: { phone: number, pin: PIN } });
  await ask(`POST ${I}/residence`, { token, body: { residence: "Invented hamlet for a contract test", unit_id: VILLAGE } });
  await ask(`POST ${I}/sim/link`, { token, body: { pin: "573914", label: "Second adult", consent_version: "v1" } });
  await ask(`GET ${I}/sim/members`, { token });
  const changed = await ask(`POST ${I}/pin/change`, { token, body: { old_pin: PIN, new_pin: PIN2 } });
  const fresh = String(changed.json.token ?? token);
  const second = await ask(`POST ${I}/login`, { body: { phone: number, pin: PIN2, person_id: id } });
  const sessions = await ask(`GET ${I}/sessions`, { token: String(second.json.token) });
  const other = (sessions.json.sessions ?? []).find((s: { current: boolean }) => !s.current)?.id;
  if (other) await ask(`POST ${I}/sessions/:id/revoke`, { token: String(second.json.token), params: { id: String(other) }, body: {} });
  const recover = await ask(`POST ${I}/pin/recover/request`, { body: { phone: number } });
  await ask(`POST ${I}/pin/recover`, { body: { phone: number, otp: String(recover.json.dev_otp), new_pin: "918273", person_id: id } });
  const back = await ask(`POST ${I}/login`, { body: { phone: number, pin: "918273", person_id: id } });
  const t = String(back.json.token ?? fresh);
  await ask(`PUT ${I}/photo`, { token: t, raw: { type: "image/jpeg", bytes: jpegBytes() } });
  await ask(`DELETE ${I}/photo`, { token: t });
  await ask(`DELETE ${I}/me`, { token: t, body: { pin: "918273" } });

  const email = "invented.person@example.org";
  const mail = await ask(`POST ${I}/signup/email/request`, { body: { email } });
  const byMail = await ask(`POST ${I}/signup/email/verify`, { body: { email, otp: String(mail.json.dev_otp), pin: PIN } });
  await ask(`POST ${I}/login/email`, { body: { email, pin: PIN } });
  const lost = await ask(`POST ${I}/pin/recover/email/request`, { body: { email } });
  await ask(`POST ${I}/pin/recover/email`, { body: { email, otp: String(lost.json.dev_otp), new_pin: PIN2 } });
  const again = await ask(`POST ${I}/login/email`, { body: { email, pin: PIN2 } });
  const added = phone();
  const addCode = await ask(`POST ${I}/signup/request`, { body: { phone: added } });
  await ask(`POST ${I}/phone/add`, { token: String(again.json.token ?? byMail.json.token), body: { phone: added, otp: String(addCode.json.dev_otp) } });

  /* volunteers: attestation, enrolment, activation, re-check */
  const volunteer = await holder("volunteer"), checker = await holder("volunteer");
  const resident = await person();
  await ask(`POST ${I}/residence`, { token: await createSessionAsync(resident.id), body: { residence: "Invented street", unit_id: VILLAGE } });
  await ask(`GET ${I}/attest/requests`, { token: volunteer.token });
  await ask(`POST ${I}/attest`, { token: volunteer.token, body: { person_id: resident.id } });

  const adult = phone();
  await ask(`POST ${I}/volunteer/enrol`, { token: volunteer.token, body: { phone: adult, context: "household", label: "Invented adult" } });
  await activate(ask, adult);
  const waiting = await ask(`POST ${I}/volunteer/enrol`, { token: volunteer.token, body: { phone: phone(), context: "shg" } });
  await ask(`GET ${I}/volunteer/enrolments`, { token: volunteer.token });
  await ask(`POST ${I}/volunteer/enrolments/:id/cancel`, { token: volunteer.token, params: { id: String(waiting.json.enrolment_id) }, body: {} });
  runRecheckSampler({ fraction: 1, rng: () => 0 });
  const tasks = await ask(`GET ${I}/volunteer/rechecks`, { token: checker.token });
  for (const task of (tasks.json.rechecks ?? []).slice(0, 3)) {
    const done = await ask(`POST ${I}/volunteer/rechecks/:id/result`, { token: checker.token, params: { id: String(task.id) }, body: { outcome: "confirmed" } });
    if (done.status === 200) break;
  }
  const helped = phone();
  await ask(`POST ${H}/volunteer/enrol`, { token: volunteer.token, body: { phone: helped, noticeShown: true, noticeVersion: "v1", contextKind: "household", label: "Invented adult" } });
}

/** The adult's side of an enrolment: the code and the one-time code arrive by SMS (here: the development outbox). */
async function activate(ask: Asker, number: string): Promise<void> {
  const sms = smsOutbox.filter((m) => m.to === number).map((m) => m.text).join("\n");
  const otp = /(?<!\d)(\d{6})(?!\d)/.exec(sms)?.[1] ?? "000000";
  const code = /activation code[^A-Za-z0-9]*([A-Za-z0-9_-]{6,})/i.exec(sms)?.[1] ?? /code:\s*([A-Za-z0-9_-]{8,})/i.exec(sms)?.[1] ?? "x";
  await ask(`POST ${I}/activate`, { body: { code, otp, pin: PIN } });
}

export async function householdWritesJourney(ask: Asker): Promise<void> {
  const adult = async () => { const number = phone(); const p = await person({ phone: number }); return { id: p.id, token: await createSessionAsync(p.id), phone: number }; };
  const head = await adult(), spouse = await adult(), brother = await adult(), cousin = await adult();
  await ask(`POST ${H}/consents`, { token: head.token, body: { purpose: "signup", version: "v1" } });
  await ask(`POST ${H}`, { token: head.token, body: {} });
  const invite = async (who: { phone: string }, relation: string) => String((await ask(`POST ${H}/members/invite`, { token: head.token, body: { phone: who.phone, relation } })).json.inviteId);
  await ask(`POST ${H}/invites/accept`, { token: spouse.token, body: { inviteId: await invite(spouse, "spouse"), pin: PIN } });
  await ask(`POST ${H}/invites/decline`, { token: brother.token, body: { inviteId: await invite(brother, "sibling") } });
  await ask(`POST ${H}/invites/report-not-agreed`, { token: cousin.token, body: { inviteId: await invite(cousin, "relative") } });
  await ask(`POST ${H}/dependents`, { token: head.token, body: { relation: "daughter", yearOfBirth: new Date().getFullYear() - 9, parentalConsentVersion: "v1" } });
  const to = { toPersonId: spouse.id };
  const propose = async () => ({ transferId: String((await ask(`POST ${H}/transfer-head`, { token: head.token, body: to })).json.transferId) });
  await ask(`POST ${H}/transfer-head/decline`, { token: spouse.token, body: await propose() });
  await ask(`POST ${H}/transfer-head/cancel`, { token: head.token, body: await propose() });
  await ask(`POST ${H}/transfer-head/accept`, { token: spouse.token, body: await propose() });
  const mine = await ask(`GET ${H}/mine`, { token: spouse.token });
  const member = (mine.json.members ?? []).find((m: { isYou: boolean; status: string }) => !m.isYou && m.status === "accepted") ?? (mine.json.members ?? []).find((m: { isYou: boolean }) => !m.isYou);
  if (member) await ask(`DELETE ${H}/members/:id`, { token: spouse.token, params: { id: String(member.id) } });
  await ask(`DELETE ${H}`, { token: spouse.token });
}

export async function moderationJourney(ask: Asker): Promise<void> {
  const G = `${C}/geo`, S = `${C}/issues`;
  await importGeoAsync({ units: [], hamlets: [{ id: "DEMO-H-CT1", en: "Contract test hamlet one", village: VILLAGE }, { id: "DEMO-H-CT2", en: "Contract test hamlet two", village: VILLAGE }], villageConstituency: [] });
  const mod = await holder("moderator"), other = await holder("moderator"), admin = await mkAdmin();
  await ask(`GET ${G}/hamlets/review`, { token: mod.token });
  await ask(`POST ${G}/hamlets/:id/approve`, { token: mod.token, params: { id: "DEMO-H-CT1" }, body: { note: "invented" } });
  await ask(`POST ${G}/hamlets/:id/reject`, { token: mod.token, params: { id: "DEMO-H-CT2" }, body: { note: "invented" } });

  const L = `${S}/moderation/lexicon`;
  const first = await ask(`POST ${L}`, { token: mod.token, body: { action: "add", list: "abuse.en", term: "contracttestword", note: "invented" } });
  await ask(`POST ${L}/:id/review`, { token: other.token, params: { id: String(first.json.id) }, body: { decision: "reject" } });
  const change = await ask(`POST ${L}/changes`, { token: mod.token, body: { op: "add", list: "abuse.en", term: "contracttestphrase", note: "invented" } });
  await ask(`POST ${L}/changes/:id/review`, { token: other.token, params: { id: String(change.json.id) }, body: { decision: "reject" } });
  await ask(`GET ${L}/changes`, { token: mod.token });

  const report = async (text: string) => { const who = await holder(); const r = await ask(`POST ${S}`, { token: who.token, body: { category: "water", village_lgd: VILLAGE, description_en: text } }); return { who, id: String(r.json.id) }; };
  const held = await report("Mr Ramesh Kumar took a bribe for the water line");
  await ask(`GET ${S}/moderation/queue`, { token: mod.token });
  await ask(`POST ${S}/:id/appeal`, { token: held.who.token, params: { id: held.id }, body: { reason: "I describe a service failure" } });
  await ask(`POST ${S}/:id/moderate`, { token: other.token, params: { id: held.id }, body: { decision: "release", note: "invented" } });
  const stuck = await report("Mr Suresh Rao took a bribe near the bus stand tap");
  await ask(`POST ${S}/:id/escalate`, { token: mod.token, params: { id: stuck.id }, body: { note: "invented" } });
  await ask(`GET ${S}/moderation/metrics`, { token: admin.token });

  const broken = await report("The overhead tank near the temple has been dry for a week");
  const officer = await holder();
  await grantIssueRole(officer.id, "officer", null, VILLAGE, "Invented officer");
  const at = { id: broken.id };
  const move = async (to: string) => await ask(`POST ${S}/:id/transition`, { token: officer.token, params: at, body: { to } });
  for (const to of ["Verified", "Assigned", "InProgress", "Resolved"]) await move(to);
  await ask(`POST ${S}/:id/rebuttal`, { token: officer.token, params: at, body: { text: "The tank was refilled and the pipe was repaired." } });
  await ask(`POST ${S}/:id/confirm`, { token: broken.who.token, params: at, body: { vote: "confirm" } });

  /* a representative's reply, revised, and a held reply reviewed */
  const rep = await holder("politician");
  const R = `${C}/representatives`;
  await ask(`POST ${R}/issues/:id/reply`, { token: rep.token, params: at, body: { text: "We have asked the department to look at the tank this week.", scheme_tags: ["jal_jeevan"] } });
  await ask(`POST ${R}/issues/:id/reply/revise`, { token: rep.token, params: at, body: { text: "The department says the tank was refilled; we will check again.", scheme_tags: ["jal_jeevan"] } });
  const second = await report("The street lamp beside the school gate does not work at night");
  const flagged = await ask(`POST ${R}/issues/:id/reply`, { token: rep.token, params: { id: second.id }, body: { text: "Mr Ramesh Kumar took a bribe and so the lamp is broken." } });
  const queue = await ask(`GET ${R}/moderation/queue`, { token: mod.token });
  const reply = (queue.json.items ?? queue.json.replies ?? [])[0]?.id ?? flagged.json.id;
  if (reply) await ask(`POST ${R}/replies/:id/review`, { token: mod.token, params: { id: String(reply) }, body: { decision: "remove", note: "invented" } });
}

export async function adminJourney(ask: Asker): Promise<void> {
  const A = `${C}/admin`;
  const joining = await holder("admin");
  const enrolled = await ask(`POST ${A}/mfa/enrol`, { token: joining.token, body: {} });
  const secret = base32Decode(String(enrolled.json.secret));
  await ask(`POST ${A}/mfa/confirm`, { token: joining.token, body: { code: totp(secret, Date.now()) } });
  await ask(`POST ${A}/mfa/verify`, { token: joining.token, body: { code: totp(secret, Date.now() + 30_000) } });

  const a = await mkAdmin(), b = await mkAdmin(), c = await mkAdmin(), subject = await holder();
  const code = (who: typeof a) => ({ "x-totp-code": who.code() });
  for (const [base, role, decision] of [["/roles/requests", "journalist", "approve"], ["/role-requests", "geo_reviewer", "approve"], ["/roles/requests", "moderator", "reject"], ["/role-requests", "eci_liaison", "reject"]] as const) {
    const r = await ask(`POST ${A}${base}`, { token: a.token, headers: code(a), body: { action: "grant", person_id: subject.id, role, reason: "invented reason for a contract test" } });
    await ask(`POST ${A}${base}/:id/${decision}`, { token: b.token, headers: code(b), params: { id: String(r.json.id) }, body: {} });
  }
  await ask(`GET ${A}/roles`, { token: a.token });
  await ask(`GET ${A}/roles/requests`, { token: a.token });
  await ask(`GET ${A}/role-requests`, { token: a.token });

  setBreakGlass(new BreakGlass({ access: { copyKey: () => Buffer.alloc(32, 7), wrapFor: async () => "stand-in-wrapped-key" }, isAdmin: () => true, recoveryKekId: "kek-recovery" }));
  try {
    const open = async () => String((await ask(`POST ${A}/breakglass/requests`, { token: a.token, headers: code(a), body: { purpose: "phone", version: 1, reason: "invented recovery drill" } })).json.id);
    const used = await open();
    for (const who of [b, c]) await ask(`POST ${A}/breakglass/requests/:id/approve`, { token: who.token, headers: code(who), params: { id: used }, body: {} });
    await ask(`POST ${A}/breakglass/requests/:id/export`, { token: a.token, headers: code(a), params: { id: used }, body: {} });
    await ask(`POST ${A}/breakglass/requests/:id/deny`, { token: b.token, headers: code(b), params: { id: await open() }, body: {} });
    await ask(`GET ${A}/breakglass/requests`, { token: a.token });
  } finally { setBreakGlass(null); }

  /* officer onboarding */
  const O = `${C}/officers`;
  const apply = async () => {
    const who = await holder();
    const media = await ask(`POST ${C}/issues/media`, { token: who.token, body: { data_base64: jpegBytes().toString("base64") } });
    const r = await ask(`POST ${O}/applications`, { token: who.token, body: { full_name: "Invented Applicant", department: "Rural Water Supply", designation: "Assistant", official_email: `invented.${crypto.randomBytes(3).toString("hex")}@ap.gov.in`, letter_ref: "media:" + media.json.id } });
    return { who, id: String(r.json.id), code: r.json.dev_email_code };
  };
  const one = await apply();
  /* the minute that must pass before a code may be sent again is moved into the past on the test database, not waited out */
  getDb().prepare("UPDATE officer_application SET email_sent_at = ? WHERE id = ?").run(day(-1), one.id);
  const resent =await ask(`POST ${O}/applications/:id/email/resend`, { token: one.who.token, params: { id: one.id }, body: {} });
  await ask(`POST ${O}/applications/:id/email/confirm`, { token: one.who.token, params: { id: one.id }, body: { code: String(resent.json.dev_email_code ?? one.code) } });
  for (const who of [a, b]) await ask(`POST ${O}/admin/applications/:id/verify`, { token: who.token, headers: code(who), params: { id: one.id }, body: { letter_checked: true, jurisdiction: VILLAGE, note: "invented check" } });
  const two = await apply();
  await ask(`POST ${O}/applications/:id/withdraw`, { token: two.who.token, params: { id: two.id }, body: {} });
  const three = await apply();
  await ask(`POST ${O}/admin/applications/:id/reject`, { token: a.token, headers: code(a), params: { id: three.id }, body: { note: "invented reason" } });
}

export async function broadcastJourney(ask: Asker): Promise<void> {
  const a = await mkAdmin(), b = await mkAdmin(), viewer = await holder();
  const B = `${C}/broadcast`, V = `${C}/videocast`, M = `${C}/media`;
  const poll = await ask(`POST ${B}/admin`, { token: a.token, headers: codeHeaders(a.token), body: { title_en: "Second contract test poll", title_te: "పరీక్ష పోల్ రెండు", questions: [{ kind: "single", text_en: "Is the road repaired?", text_te: "రోడ్డు మరమ్మతు అయిందా?", options: [{ label_en: "Yes", label_te: "అవును" }, { label_en: "No", label_te: "కాదు" }] }] } });
  const pending = await ask(`GET ${B}/pending`, { token: viewer.token });
  const found = pending.json.poll;
  /* one list of option positions per question */
  if (found) await ask(`POST ${B}/:id/answer`, { token: viewer.token, params: { id: String(found.id) }, body: { answers: found.questions.map(() => [0]) } });
  await ask(`POST ${B}/admin/:id/close`, { token: a.token, headers: codeHeaders(a.token), params: { id: String(poll.json.id) }, body: {} });

  const video = async () => String((await ask(`POST ${V}/admin`, { token: a.token, headers: codeHeaders(a.token), body: { title_en: "Contract test broadcast", credit: "Invented for a contract test", media_url: "http://localhost/broadcast.mp4", confirm_neutral: true, confirm_rights: true } })).json.id);
  const shown = await video();
  await ask(`POST ${V}/admin/:id/approve`, { token: b.token, headers: codeHeaders(b.token), params: { id: shown }, body: { captions_hash: "" } });
  await ask(`POST ${V}/:id/view`, { token: viewer.token, params: { id: shown }, body: {} });
  await ask(`POST ${V}/admin/:id/recall`, { token: a.token, headers: codeHeaders(a.token), params: { id: shown }, body: { note: "Withdrawn in a contract test" } });
  await ask(`POST ${V}/admin/:id/reject`, { token: b.token, headers: codeHeaders(b.token), params: { id: await video() }, body: {} });
  const window = await ask(`POST ${V}/admin/windows`, { token: a.token, headers: codeHeaders(a.token), body: { label: "Contract test silence window", starts_at: day(40), ends_at: day(41) } });
  await ask(`GET ${V}/admin/windows`, { token: a.token });
  await ask(`POST ${V}/admin/windows/:id/end`, { token: b.token, headers: codeHeaders(b.token), params: { id: String(window.json.id) }, body: {} });

  /* the remaining media source writes; the addresses are this process itself, nothing outside is asked */
  const local = ask.base;
  const news = await ask(`POST ${M}/admin/sources`, { token: a.token, headers: codeHeaders(a.token), body: { kind: "news", name_en: "Local Test Feed", site_url: local + "/", feed_url: local + "/healthz", state: "AP" } });
  const nid = { id: String(news.json.id) };
  await ask(`POST ${M}/admin/sources/:id/permission`, { token: a.token, headers: codeHeaders(a.token), params: nid, body: { permission_note: "Invented permission for a contract test", permission_date: "2026-11-20", contact: "desk@example.net" } });
  await ask(`POST ${M}/admin/sources/:id/enable`, { token: b.token, headers: codeHeaders(b.token), params: nid, body: {} });
  await ask(`POST ${M}/admin/sources/:id/refresh`, { token: a.token, headers: codeHeaders(a.token), params: nid, body: {} });
  const live = await ask(`POST ${M}/admin/sources`, { token: a.token, headers: codeHeaders(a.token), body: { kind: "live", name_en: "Local Test Channel", site_url: local + "/", stream_url: local + "/healthz", permission_note: "Invented permission for a contract test", permission_date: "2026-11-20", contact: "desk@example.net" } });
  const lid = { id: String(live.json.id) };
  await ask(`POST ${M}/admin/sources/:id/check`, { token: a.token, headers: codeHeaders(a.token), params: lid, body: {} });
  await ask(`POST ${M}/admin/sources/:id/stream`, { token: a.token, headers: codeHeaders(a.token), params: lid, body: { stream_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", link: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } });

  const E = `${C}/eci`;
  const liaison = await holder("eci_liaison");
  const need = await ask(`POST ${E}/requirements`, { token: liaison.token, body: { scope: "central", title: "Invented requirement", detail: "For a contract test" } });
  await ask(`PATCH ${E}/requirements/:id`, { token: liaison.token, params: { id: String(need.json.id) }, body: { status: "done" } });
  const line = await ask(`POST ${E}/budget`, { token: liaison.token, body: { scope: "state", state: "AP", label: "Invented budget line", planned_inr: 1000 } });
  await ask(`PATCH ${E}/budget/:id`, { token: liaison.token, params: { id: String(line.json.id) }, body: { spent_inr: 10 } });
  const date = await ask(`POST ${E}/schedule`, { token: liaison.token, body: { state: "AP", election: "Invented election", phase: "Invented phase", on_date: "2099-05-01", source_url: "https://example.org/invented" } });
  await ask(`PATCH ${E}/schedule/:id`, { token: liaison.token, params: { id: String(date.json.id) }, body: { status: "proposed" } });
  await ask(`GET ${E}/requirements`, { token: liaison.token });
  await ask(`GET ${E}/budget`, { token: liaison.token });
  await ask(`GET ${E}/schedule`, { token: liaison.token });
  await ask(`GET ${E}/history`, { token: liaison.token });
}

export async function notifyWritesJourney(ask: Asker): Promise<void> {
  const N = `${C}/notify`;
  setNotifyClock(() => NOON);
  setWebAuthnConfig({ rpId: "localhost", rpName: "contract test", origins: [ORIGIN] });
  try {
    const citizen = await mkPerson();
    await ask(`PUT ${N}/prefs`, { token: citizen.token, body: { categories: { service: true } } });
    await ask(`PUT ${N}/antiphish`, { token: citizen.token, body: { word: "mango tree" } });
    await ask(`GET ${N}/antiphish`, { token: citizen.token });
    await ask(`POST ${N}/devices`, { token: citizen.token, body: { token: "invented-device-token-0123456789", platform: "android" } });
    await ask(`GET ${N}/devices`, { token: citizen.token });

    const org = await mkOrg("department", "Contract Test Department");
    const a = org.a, b = org.b;
    const code = (who: typeof a) => ({ "x-totp-code": who.code() });
    const A = `${N}/admin`;
    const requested = async (name: string) => String((await ask(`POST ${A}/orgs`, { token: a.token, headers: code(a), body: { name, kind: "department", letter_ref: "GO/2026/19", email_domain: "revenue.ap.gov.in", contact: "pio@revenue.ap.gov.in" } })).json.id);
    await ask(`POST ${A}/orgs/:id/verify`, { token: b.token, headers: code(b), params: { id: await requested("Invented Department One") }, body: {} });
    await ask(`POST ${A}/orgs/:id/reject`, { token: b.token, headers: code(b), params: { id: await requested("Invented Department Two") }, body: {} });

    const requestSender = async () => String((await ask(`POST ${A}/senders`, { token: a.token, headers: code(a), body: { org_id: org.id, person_id: (await mkPerson({ unit: null })).id, role: "department_sender" } })).json.id);
    const joined = await requestSender();
    await ask(`POST ${A}/senders/:id/approve`, { token: b.token, headers: code(b), params: { id: joined }, body: {} });
    await ask(`POST ${A}/senders/:id/reject`, { token: b.token, headers: code(b), params: { id: await requestSender() }, body: {} });

    const first = await mkSender(org, "department_sender", "es256", false);
    const options = await ask(`POST ${N}/webauthn/register/options`, { token: first.token, body: {} });
    await ask(`POST ${N}/webauthn/register/verify`, { token: first.token, body: first.authn.register(String(options.json.challenge)) });
    const approver = await mkSender(org, "department_sender");
    await ask(`POST ${N}/messages/lint`, { token: first.token, body: MSG });
    const draftMessage = async () => String((await ask(`POST ${N}/messages`, { token: first.token, body: MSG })).json.id);
    const assertion = async (who: Sender, id: string, purpose: string) => who.authn.assert(String((await ask(`POST ${N}/messages/:id/challenge`, { token: who.token, params: { id }, body: { purpose } })).json.challenge));
    const sent = await draftMessage();
    await ask(`GET ${N}/messages/:id`, { token: first.token, params: { id: sent } });
    await ask(`POST ${N}/messages/:id/approve`, { token: approver.token, params: { id: sent }, body: { assertion: await assertion(approver, sent, "approve") } });
    await ask(`POST ${N}/messages/:id/send`, { token: first.token, params: { id: sent }, body: { assertion: await assertion(first, sent, "send") } });
    await ask(`GET ${N}/messages`, { token: first.token });
    await ask(`POST ${N}/messages/:id/cancel`, { token: first.token, params: { id: await draftMessage() }, body: {} });
    const inbox = await ask(`GET ${N}/inbox`, { token: citizen.token });
    const item = inbox.json.items?.[0]?.id ?? inbox.json.items?.[0]?.message_id;
    if (item) await ask(`POST ${N}/inbox/:id/read`, { token: citizen.token, params: { id: String(item) }, body: {} });
    await ask(`POST ${N}/unsubscribe`, { token: citizen.token, body: {} });
    await ask(`DELETE ${N}/devices`, { token: citizen.token });

    const credentials = await ask(`GET ${A}/credentials`, { token: a.token, query: "sender=" + first.senderId });
    const credential = credentials.json.credentials?.[0]?.id;
    if (credential) await ask(`POST ${A}/credentials/:id/revoke`, { token: a.token, headers: code(a), params: { id: String(credential) }, body: {} });
    await ask(`POST ${A}/senders/:id/revoke`, { token: a.token, headers: code(a), params: { id: joined }, body: {} });
    const kill = await ask(`POST ${A}/kill`, { token: a.token, headers: code(a), body: { scope: "org", target: org.id, org_id: org.id, reason: "invented stop for a contract test" } });
    const killed = { id: String(kill.json.id) };
    await ask(`POST ${A}/kill/:id/release-request`, { token: a.token, headers: code(a), params: killed, body: {} });
    await ask(`POST ${A}/kill/:id/release-approve`, { token: b.token, headers: code(b), params: killed, body: {} });
    await ask(`GET ${A}/kill`, { token: a.token });
  } finally { setNotifyClock(() => new Date()); }
}

export async function assistedJourney(ask: Asker): Promise<void> {
  const S = `${C}/assisted`;
  const coordinator = await holder("assist_coordinator"), reviewer = await holder("assist_reviewer");
  const a = await holder("volunteer"), b = await holder("volunteer");
  const pair = await ask(`POST ${S}/pairs`, { token: coordinator.token, body: { village_lgd: VILLAGE, member_a: a.id, member_b: b.id, label: "Contract test pair" } });
  const pid = { id: String(pair.json.id) };
  await ask(`GET ${S}/my-pair`, { token: a.token });
  const ticks = { adult: true, explained: true, willing_self: true, deletion_known: true };
  const record = async (text: string) => (await ask(`POST ${S}/records`, { token: a.token, headers: { "x-assist-partner-authorization": "Bearer " + b.token }, body: { category: "water", description_en: text, adult_attested: true, consent_a: ticks, consent_b: ticks } })).json;
  const one = await record("The hand pump beside the panchayat office leaks");
  const two = await record("The drain behind the weekly market is blocked");
  const three = await record("The culvert on the lower road has collapsed");
  await ask(`POST ${S}/receipts/status`, { body: { code: String(one.receipt_code) } });
  await ask(`POST ${S}/receipts/report`, { body: { code: String(one.receipt_code) } });
  await ask(`GET ${S}/rechecks`, { token: reviewer.token });
  await ask(`POST ${S}/rechecks/:id`, { token: reviewer.token, params: { id: String(one.id) }, body: { outcome: "confirmed", note: "invented" } });
  await ask(`POST ${S}/receipts/delete`, { body: { code: String(two.receipt_code) } });
  await ask(`GET ${S}/pairs/:id/records`, { token: coordinator.token, params: pid });
  const ask1 = await ask(`POST ${S}/delete-requests`, { token: coordinator.token, body: { record_id: String(three.id), reason: "the person lost the paper receipt" } });
  await ask(`GET ${S}/delete-requests`, { token: coordinator.token });
  await ask(`POST ${S}/delete-requests/:id/approve`, { token: (await holder("assist_reviewer")).token, params: { id: String(ask1.json.id) }, body: {} });
  const four = await record("The notice board lamp at the bus shelter is broken");
  const ask2 = await ask(`POST ${S}/delete-requests`, { token: coordinator.token, body: { record_id: String(four.id), reason: "the person lost the paper receipt" } });
  await ask(`POST ${S}/delete-requests/:id/reject`, { token: (await holder("assist_reviewer")).token, params: { id: String(ask2.json.id) }, body: {} });
  await ask(`POST ${S}/pairs/:id/suspend`, { token: coordinator.token, params: pid, body: { reason: "invented complaint" } });
  await ask(`POST ${S}/pairs/:id/reinstate`, { token: coordinator.token, params: pid, body: { reason: "invented complaint closed" } });
  await ask(`POST ${S}/areas/:lgd/suspend`, { token: coordinator.token, params: { lgd: VILLAGE }, body: { reason: "invented hold" } });
  await ask(`GET ${S}/areas/holds`, { token: coordinator.token });
  await ask(`POST ${S}/areas/:lgd/resume`, { token: coordinator.token, params: { lgd: VILLAGE }, body: { reason: "invented hold lifted" } });
  await ask(`GET ${S}/alerts`, { token: coordinator.token });
  await ask(`GET ${S}/pairs`, { token: coordinator.token });

  const x = await mkAdmin(), y = await mkAdmin();
  const code = (who: typeof x) => ({ "x-totp-code": who.code() });
  await ask(`POST ${S}/pairs/:id/suspend`, { token: coordinator.token, params: pid, body: { reason: "invented second complaint" } });
  await ask(`POST ${S}/pairs/:id/reinstate-request`, { token: x.token, headers: code(x), params: pid, body: { reason: "invented review done" } });
  const switchOff = async () => ({ id: String((await ask(`POST ${S}/switch/requests`, { token: x.token, headers: code(x), body: { action: "disable", reason: "invented switch test" } })).json.id) });
  await ask(`POST ${S}/switch/requests/:id/reject`, { token: y.token, headers: code(y), params: await switchOff(), body: {} });
  const off = await switchOff();
  await ask(`GET ${S}/switch`, { token: x.token });
  await ask(`POST ${S}/switch/requests/:id/approve`, { token: y.token, headers: code(y), params: off, body: {} });
  /* and on again: the reads that follow describe assisted participation as it normally is */
  const on = await ask(`POST ${S}/switch/requests`, { token: x.token, headers: code(x), body: { action: "enable", reason: "invented switch test over" } });
  await ask(`POST ${S}/switch/requests/:id/approve`, { token: y.token, headers: code(y), params: { id: String(on.json.id) }, body: {} });
}

export async function staffJourney(ask: Asker): Promise<void> {
  const Q = `${C}/consultations`;
  const officer = await holder("officer"), admin = await holder("admin"), mod = await holder("moderator");
  const d = draft({ opens_at: new Date(Date.now() - 3_600_000).toISOString(), closes_at: day(20) }) as { clauses: Record<string, unknown>[] } & Record<string, unknown>;
  d.clauses[0].audio = [{ group: "farmers", file_id: "aud-contract", duration_s: 4, status: "recorded" }];
  const made = await ask(`POST ${Q}`, { token: officer.token, body: d });
  const id = { id: String(made.json.id) };
  await ask(`PATCH ${Q}/:id`, { token: officer.token, params: id, body: d });
  await ask(`POST ${Q}/:id/submit`, { token: officer.token, params: id, body: {} });
  for (let i = 0; i < 2; i++) await ask(`POST ${Q}/:id/panel/review`, { token: (await holder("admin")).token, params: id, body: { decision: "approve", notes: "plain language ok" } });
  await ask(`POST ${Q}/:id/publish`, { token: officer.token, params: id, body: {} });
  const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(3996, 1)]);
  await ask(`POST ${Q}/:id/audio/upload`, { token: officer.token, params: id, query: "clause=1&group=farmers", raw: { type: "audio/ogg", bytes: ogg } });
  await ask(`POST ${Q}/:id/audio/review`, { token: admin.token, params: id, body: { clause: 1, group: "farmers" } });
  await ask(`GET ${Q}/:id/clauses/:n/audio/:group`, { params: { ...id, n: "1", group: "farmers" } });
  const comment = async (text: string) => { const p = await holder(); getDb().prepare("UPDATE persons SET tier = 'T1' WHERE id = ?").run(p.id); return await ask(`POST ${Q}/:id/feedback`, { token: p.token, params: id, body: { clause: 1, stance: "support", comment: text } }); };
  await comment("The yard fee should be lower for small farmers.");
  await comment("Mr Ramesh Kumar took a bribe over this yard fee.");
  const held = await ask(`GET ${Q}/:id/comments/held`, { token: mod.token, params: id });
  const fid = (held.json.items ?? held.json.comments ?? [])[0]?.feedback_id ?? (held.json.items ?? held.json.comments ?? [])[0]?.id;
  if (fid) await ask(`POST ${Q}/:id/comments/:fid/moderate`, { token: mod.token, params: { ...id, fid: String(fid) }, body: { decision: "reject" } });
  const seen = await ask(`GET ${Q}/:id/analyst`, { token: officer.token, params: id });
  const first = JSON.stringify(seen.json).match(/"(?:feedback_id|id)":"([0-9a-f-]{36})"/)?.[1];
  const public_ = await ask(`GET ${Q}/:id/comments`, { params: id });
  const shown = (public_.json.items ?? public_.json.comments ?? [])[0]?.id ?? first;
  await ask(`POST ${Q}/:id/review/comments`, { token: officer.token, headers: codeHeaders(officer.token), params: id, body: { feedback_ids: [String(shown)] } });
  await ask(`POST ${Q}/:id/review/run`, { token: officer.token, headers: codeHeaders(officer.token), params: id, body: {} });
  await ask(`POST ${Q}/:id/themes`, { token: officer.token, params: id, body: { label_en: "Yard fee burden on small farmers", clause: 1 } });
  const changed = JSON.parse(JSON.stringify(d)) as typeof d;
  changed.clauses[1].summary_en = String(changed.clauses[1].summary_en) + " This sentence was added in a contract test.";
  await ask(`POST ${Q}/:id/corrections`, { token: officer.token, params: id, body: { reason_en: "Invented correction of a wording", clauses: [{ n: 2, summary_en: changed.clauses[1].summary_en }] } });
  await ask(`GET ${Q}/:id/corrections`, { token: officer.token, params: id });
  await ask(`POST ${Q}/:id/close`, { token: officer.token, params: id, body: {} });
  await ask(`GET ${Q}/:id/closing-report/preview`, { token: officer.token, params: id });
  for (const clause of [1, 2]) await ask(`POST ${Q}/:id/closing-report/responses`, { token: officer.token, params: id, body: { clause, kind: "response", text_en: "We will look at this clause again before the final text." } });
  await ask(`POST ${Q}/:id/closing-report/publish`, { token: (await holder("admin")).token, params: id, body: {} });
  await ask(`POST ${Q}/:id/complete`, { token: officer.token, params: id, body: {} });

  /* surveys: edit, cancel, one anonymous answer through the blind credential */
  const V = `${C}/surveys`;
  const creator = await holder("admin");
  const opt = (en: string) => ({ label_en: en, label_te: "ఎంపిక " + en, prefer_not: false });
  const body = { topic_class: "issue_service", title_en: "Street lighting in your village", title_te: "మీ గ్రామంలో వీధి దీపాలు", scope: { state: "AP", units: {} }, opens_at: new Date().toISOString(), closes_at: day(7),
    questions: [{ kind: "single", text_en: "Do the street lamps work at night in your village?", text_te: "మీ గ్రామంలో వీధి దీపాలు రాత్రి వెలుగుతున్నాయా?", options: [opt("Yes"), opt("No")] }] };
  const survey = async () => ({ id: String((await ask(`POST ${V}`, { token: creator.token, body })).json.id) });
  const dropped = await survey();
  await ask(`PATCH ${V}/:id`, { token: creator.token, params: dropped, body });
  await ask(`POST ${V}/:id/submit`, { token: creator.token, params: dropped, body: {} });
  await ask(`POST ${V}/:id/cancel`, { token: creator.token, params: dropped, body: { reason_code: "creator_withdrew", reason_text: "Invented cancellation of this survey for a contract test of the response shape." } });
  const open = await survey();
  await ask(`POST ${V}/:id/submit`, { token: creator.token, params: open, body: {} });
  for (let i = 0; i < 2; i++) await ask(`POST ${V}/:id/panel/review`, { token: (await holder("admin")).token, params: open, body: { decision: "approve", notes: "fine" } });
  await ask(`POST ${V}/:id/open`, { token: creator.token, params: open, body: {} });
  const voter = await person();
  getDb().prepare("UPDATE persons SET tier = 'T1', residence_unit = ?, eligible_from = ? WHERE id = ?").run(VILLAGE, day(-40), voter.id);
  const token = await createSessionAsync(voter.id);
  const eligible = await ask(`GET ${V}/:id/credential/eligibility`, { token, params: open });
  const keyClass = String(eligible.json.key_class ?? "T1");
  const keyRes = await ask(`GET ${V}/:id/credential/key`, { params: open, query: "class=" + keyClass });
  if (keyRes.json.key) {
    const key = client.keyFromJwk(keyRes.json.key);
    const state = await client.blind(key);
    const signed = await ask(`POST ${V}/:id/credential/request`, { token, params: open, body: { blinded: state.blindedB64, nonce: crypto.randomBytes(16).toString("base64url"), key_class: keyClass } });
    if (signed.json.blind_signature) {
      const signature = await client.finalize(key, state, signed.json.blind_signature);
      const shownSurvey = await ask(`GET ${V}/:id`, { params: open });
      const question = (shownSurvey.json.questions ?? shownSurvey.json.survey?.questions)?.[0];
      await ask(`POST ${V}/:id/respond`, { params: open, body: { token: state.tokenB64, prefix: state.prefixB64, signature, answers: { [question?.id ?? "q1"]: question?.options?.[0]?.id ?? "a" }, strata: { age_band: "25-34", gender: "F", mandal: "DEMO-M-KLP" } } });
    }
  }
}

export async function operationsJourney(ask: Asker, countdayDir: string): Promise<void> {
  /* a held count-day figure, written into the temporary folder as the ingest would */
  const review = path.join(countdayDir, "AP", "review");
  fs.mkdirSync(review, { recursive: true });
  fs.writeFileSync(path.join(review, "pending.json"), JSON.stringify(Object.fromEntries(["ct-1", "ct-2"].map((id) => [id, { id, acNo: 1, kind: "anomaly", reasons: ["invented"] }]))));
  const a = await mkAdmin(), b = await mkAdmin();
  const R = "/api/v1/countday/:state/review";
  await ask(`GET ${R}`, { token: a.token });
  await ask(`POST ${R}/:id/approve`, { token: a.token, headers: codeHeaders(a.token), params: { id: "ct-1" }, body: { note: "invented" } });
  await ask(`POST ${R}/:id/reject`, { token: b.token, headers: codeHeaders(b.token), params: { id: "ct-2" }, body: { note: "invented" } });
  await ask("POST /api/v1/people/admin/takedowns", { token: a.token, headers: codeHeaders(a.token), body: { kind: "photo", key: "invented-contract-test-key", active: true } });
  const list = await ask("GET /api/v1/photos/admin/submissions", { token: a.token });
  const submission = (list.json.submissions ?? list.json.items ?? [])[0]?.id;
  if (submission) await ask("POST /api/v1/photos/admin/submissions/:id/decide", { token: a.token, headers: codeHeaders(a.token), params: { id: String(submission) }, body: { status: "rejected", note: "invented" } });

  /* telephone webhooks, signed with the secret of this test run */
  const secret = process.env.CIVIC_IVR_WEBHOOK_SECRET!;
  let n = 0;
  const signed = async (route: string, body: unknown, key = secret) => {
    const ts = String(Date.now() + ++n);
    return await ask(route, { body, headers: { "x-civic-timestamp": ts, "x-civic-signature": webhookSignature(key, ts, JSON.stringify(body)) } });
  };
  const CH = `${C}/channels`;
  const call = await signed(`POST ${CH}/missed-call`, { from: phone(), aggregatorCallId: "contract-call-0001" });
  await signed(`POST ${CH}/ivr`, { callId: String(call.json.callId) });
  await signed(`POST ${CH}/ivr`, { callId: String(call.json.callId), digits: "2" });
  const caller = phone();
  const p = await person({ phone: caller });
  getDb().prepare("UPDATE persons SET residence_unit = ? WHERE id = ?").run(VILLAGE, p.id);
  const base = process.env.CIVIC_INTERNAL_BASE;
  process.env.CIVIC_INTERNAL_BASE = ask.base;
  try { await signed(`POST ${CH}/voice-note`, { from: caller, audioKey: "ivr/contract-test-note", category: "water", pin: PIN }); }
  finally { if (base === undefined) delete process.env.CIVIC_INTERNAL_BASE; else process.env.CIVIC_INTERNAL_BASE = base; }
  const receiptSecret = process.env.CIVIC_SMS_RECEIPT_SECRET;
  process.env.CIVIC_SMS_RECEIPT_SECRET = "contract-test-receipt-secret";
  setSmsGateway({ transport: {}, handleReceipt: () => ({ matched: false, applied: false }), health: () => ({ degraded: false }) } as unknown as Parameters<typeof setSmsGateway>[0]);
  try { await signed(`POST ${CH}/sms-receipt`, { receipts: [{ message_id: "invented-message", status: "delivered" }] }, "contract-test-receipt-secret"); }
  finally { setSmsGateway(null); if (receiptSecret === undefined) delete process.env.CIVIC_SMS_RECEIPT_SECRET; else process.env.CIVIC_SMS_RECEIPT_SECRET = receiptSecret; }
}

/**
 * Uploads through the media store with MEDIA_UPLOADS_ENABLED=1 (S-247, S-258, S-269): a member's private photo (read, then deleted), a public
 * poster (read through its signed link and the public content route), and library videos (register, state of processing, replace, take down).
 * Every file is a few invented bytes with the right magic numbers, held in a temporary folder (MEDIA_STORE_DIR) that the run removes.
 * The stand-ins: the local-folder object store (not an S3-compatible one) and the heuristic scanner (not a virus scanner).
 */
export async function mediaStoreJourney(ask: Asker): Promise<void> {
  const M = `${C}/media`;
  const a = await mkAdmin(), b = await mkAdmin(), member = await holder();
  /* a few bytes that say they are a ten second MP4: with video serving on, a registration reads the length */
  const box = (type: string, body: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(10_000, 16);
  const mp4 = (n: number) => Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isomiso2", "latin1")), box("moov", box("mvhd", mvhd)), box("mdat", Buffer.alloc(3000, n))]);
  const seg = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  const poster = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from("contract-poster"), Buffer.from([0xff, 0xd9])]);
  const sha = (f: Buffer) => crypto.createHash("sha256").update(f).digest("hex");
  /** Ticket, send to the signed URL, complete (with an Idempotency-Key, as a client that retries would). Returns the media id. */
  const upload = async (token: string, purpose: string, file: Buffer, type: string): Promise<string> => {
    const t = await ask(`POST ${M}/uploads`, { token, body: { purpose, filename: "contract" + (type === "video/mp4" ? ".mp4" : ".jpg"), content_type: type, size_bytes: file.length, sha256: sha(file) } });
    const id = String(t.json.upload_id);
    await ask(`PUT ${M}/blob`, { query: String(t.json.url).split("?")[1], raw: { type, bytes: file } });
    await ask(`POST ${M}/uploads/:uploadId/complete`, { token, params: { uploadId: id }, body: {}, headers: { "idempotency-key": crypto.randomUUID() } });
    return id;
  };

  /* a member's private photo: read by its owner, then deleted */
  const photo = await upload(member.token, "issue_photo", jpegBytes(), "image/jpeg");
  await ask(`GET ${M}/:mediaId`, { token: member.token, params: { mediaId: photo } });
  await ask(`GET ${M}/:mediaId/content`, { token: member.token, params: { mediaId: photo } });
  await ask(`DELETE ${M}/:mediaId`, { token: member.token, params: { mediaId: photo } });

  /* a public poster: readable without a session, by its signed link and by the content route */
  const pub = await upload(a.token, "video_poster", poster, "image/jpeg");
  const view = await ask(`GET ${M}/:mediaId`, { token: member.token, params: { mediaId: pub } });
  const link = String(view.json.url ?? "");
  if (link.includes("/blob?")) await ask(`GET ${M}/blob`, { query: link.split("?")[1] });
  await ask(`GET ${M}/:mediaId/content`, { params: { mediaId: pub } });

  /* library videos: register (second factor), processing state, replace, take down; the second admin approves nothing here (the item stays pending) */
  const code = (who: typeof a) => ({ "x-totp-code": who.code() });
  const text = { title_en: "Contract test video", note_en: "Invented for a contract test", credit: "Invented for a contract test", confirm_neutral: true, confirm_rights: true };
  const first = await upload(a.token, "video", mp4(1), "video/mp4");
  const registered = await ask(`POST ${M}/admin/library-videos`, { token: a.token, headers: code(a), body: { media_id: first, ...text } });
  const videoId = String(registered.json.video_id);
  await ask(`GET ${M}/admin/videos/:videoId/transcode`, { token: a.token, params: { videoId } });
  const second = await upload(a.token, "video", mp4(2), "video/mp4");
  const replaced = await ask(`POST ${M}/admin/library-videos/:videoId/replace`, { token: b.token, headers: code(b), params: { videoId }, body: { media_id: second, ...text } });
  await ask(`POST ${M}/admin/library-videos/:videoId/takedown`, { token: b.token, headers: code(b), params: { videoId: String(replaced.json.video_id) }, body: { note: "invented takedown for a contract test" } });

  /* video for members (S-260): captions while pending, approval, the signed addresses, processing with the fake transcoder */
  const third = await upload(a.token, "video", mp4(3), "video/mp4");
  const item = String((await ask(`POST ${M}/admin/library-videos`, { token: a.token, headers: code(a), body: { media_id: third, ...text } })).json.video_id);
  const vtt = "WEBVTT\n\n00:00.000 --> 00:02.000\nInvented caption.\n";
  await ask(`PUT ${M}/admin/videos/:videoId/captions/:lang`, { token: a.token, headers: code(a), params: { videoId: item, lang: "en" }, body: { vtt } });
  await ask(`PUT ${M}/admin/videos/:videoId/captions/:lang`, { token: a.token, headers: code(a), params: { videoId: item, lang: "te" }, body: { vtt } });
  await ask(`DELETE ${M}/admin/videos/:videoId/captions/:lang`, { token: a.token, headers: code(a), params: { videoId: item, lang: "te" } });
  const read = await ask(`GET ${M}/admin/videos/:videoId/captions`, { token: a.token, params: { videoId: item } });
  await ask(`POST ${C}/videocast/admin/:id/approve`, { token: b.token, headers: codeHeaders(b.token), params: { id: item }, body: { captions_hash: String(read.json.captions_hash) } });
  await runTranscodeQueue(new Date(), { transcoder: new FakeTranscoder() });
  const list = await ask(`GET ${C}/videocast`, { token: member.token });
  const url = String((list.json.items as { id: string; media_url: string }[] | undefined)?.find((x) => x.id === item)?.media_url ?? "");
  const token = url.split("/play/")[1]?.split("/")[0] ?? "";
  await ask(`GET ${M}/play/:token/:videoId/:name`, { params: { token, videoId: item, name: "original" } });
  await ask(`GET ${M}/play/:token/:videoId/:label/:name`, { params: { token, videoId: item, label: "360p", name: "index.m3u8" } });
  await ask(`GET ${C}/videocast/admin`, { token: a.token });
}
