/** Longer journeys that bring items into the states their reads need (a closed consultation with a report, an open survey, an invite, a sender). */
import crypto from "node:crypto";
import { getDb } from "../../server/civic/core";
import * as notify from "../../server/civic/notify/service";
import { MockGrievanceAdapter, setGrievanceAdapter } from "../../server/civic/representatives";
import { publishDueSurveys } from "../../server/civic/surveys/results";
import { draft } from "../civic/consultations/helpers";
import { codeHeaders, mkAdmin, mkOrg, mkPerson } from "../civic/notify/helpers";
import { holder, VILLAGE } from "../authz/world";
import type { Asker } from "./scenarios";

const C = "/api/v1/civic";
const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const earlier = () => new Date(Date.now() - 3_600_000).toISOString();

export async function consultationJourney(ask: Asker): Promise<void> {
  const officer = await holder("officer");
  const made = await ask(`POST ${C}/consultations`, { token: officer.token, body: draft({ opens_at: earlier(), closes_at: later(20) }) });
  const id = String(made.json.id), at = (token?: string, body?: unknown) => ({ token, body, params: { id } });
  await ask(`POST ${C}/consultations/:id/submit`, at(officer.token, {}));
  for (let i = 0; i < 2; i++) await ask(`POST ${C}/consultations/:id/panel/review`, at((await holder("admin")).token, { decision: "approve", notes: "plain language ok" }));
  await ask(`POST ${C}/consultations/:id/publish`, at(officer.token, {}));
  const citizen = await holder();
  getDb().prepare("UPDATE persons SET tier = 'T1' WHERE id = ?").run(citizen.id);
  await ask(`POST ${C}/consultations/:id/feedback`, at(citizen.token, { clause: 1, stance: "support" }));
  await ask(`GET ${C}/consultations/:id/mine`, at(citizen.token));
  await ask(`GET ${C}/consultations/mine`, { token: officer.token });
  await ask(`GET ${C}/consultations/:id/corrections`, at(officer.token));
  await ask(`GET ${C}/consultations`);
  await ask(`GET ${C}/consultations/:id`, at());
  await ask(`POST ${C}/consultations/:id/close`, at(officer.token, {}));
  await ask(`GET ${C}/consultations/:id/figures`, at());
  await ask(`GET ${C}/consultations/:id/comments`, at());
  await ask(`GET ${C}/consultations/:id/log`, at());
  await ask(`GET ${C}/consultations/:id/closing-report/preview`, at(officer.token));
  for (const clause of [1, 2]) await ask(`POST ${C}/consultations/:id/closing-report/responses`, at(officer.token, { clause, kind: "response", text_en: "We will look at this clause again before the final text." }));
  await ask(`POST ${C}/consultations/:id/closing-report/publish`, at((await holder("admin")).token, {}));
  await ask(`GET ${C}/consultations/:id/closing-report`, at());
}

export async function surveyJourney(ask: Asker): Promise<void> {
  const creator = await holder("admin");
  const opt = (en: string) => ({ label_en: en, label_te: "ఎంపిక " + en, prefer_not: false });
  const made = await ask(`POST ${C}/surveys`, { token: creator.token, body: {
    topic_class: "issue_service", title_en: "Drinking water supply in your village", title_te: "మీ గ్రామంలో తాగునీటి సరఫరా", scope: { state: "AP", units: {} },
    opens_at: new Date().toISOString(), closes_at: later(7),
    questions: [{ kind: "single", text_en: "How reliable is the drinking water supply in your village?", text_te: "మీ గ్రామంలో తాగునీటి సరఫరా ఎంత నమ్మదగినది?", options: [opt("Reliable"), opt("Unreliable")] }],
  } });
  const id = String(made.json.id), at = (token?: string, body?: unknown) => ({ token, body, params: { id } });
  await ask(`GET ${C}/surveys/mine`, { token: creator.token });
  await ask(`POST ${C}/surveys/:id/submit`, at(creator.token, {}));
  for (let i = 0; i < 2; i++) await ask(`POST ${C}/surveys/:id/panel/review`, at((await holder("admin")).token, { decision: "approve", notes: "fine" }));
  await ask(`POST ${C}/surveys/:id/open`, at(creator.token, {}));
  await ask(`GET ${C}/surveys`);
  await ask(`GET ${C}/surveys/:id`, at());
  await ask(`GET ${C}/surveys/:id/versions/:n`, { params: { id, n: "1" } });
  await ask(`GET ${C}/surveys/:id/credential/eligibility`, at((await mkPerson({ unit: VILLAGE })).token));
  await ask(`GET ${C}/surveys/:id/credential/key`, at());
  await ask(`GET ${C}/surveys/registry/log`);
  await ask(`POST ${C}/surveys/:id/close`, at(creator.token, {}));
  await publishDueSurveys(new Date(Date.now() + 1000)); // the scheduled job, run once
  await ask(`GET ${C}/surveys/:id/results`, at());
  await ask(`GET ${C}/surveys/:id/results/method`, at());
  await ask(`GET ${C}/survey-admin/responses`, { token: creator.token });
}

export async function householdJourney(ask: Asker): Promise<void> {
  const head = await holder(), phone = "+919812345670";
  await ask(`POST ${C}/households`, { token: head.token, body: {} });
  const invite = await ask(`POST ${C}/households/members/invite`, { token: head.token, body: { phone, relation: "spouse" } });
  await ask(`GET ${C}/households/mine`, { token: head.token });
  const inviteId = invite.json.inviteId ?? invite.json.id;
  if (inviteId) await ask(`GET ${C}/households/invites/:inviteId/notice`, { params: { inviteId: String(inviteId) } });
}

export async function notifyJourney(ask: Asker): Promise<void> {
  const org = await mkOrg();
  const person = await mkPerson({ unit: null });
  const sender = await notify.requestSender(org.a.id, { org_id: org.id, person_id: person.id, role: "department_sender" });
  await notify.decideSender(org.b.id, sender.id, true);
  await ask(`GET ${C}/notify/senders`);
  await ask(`GET ${C}/notify/senders/:org_id/log`, { params: { org_id: org.id } });
  await ask(`GET ${C}/notify/sender/me`, { token: person.token });
  const admin = await mkAdmin();
  await ask(`GET ${C}/notify/admin/orgs`, { token: admin.token });
  await ask(`GET ${C}/notify/admin/senders`, { token: admin.token });
  await ask(`GET ${C}/notify/admin/credentials`, { token: admin.token, query: "sender=" + sender.id });
  await ask(`POST ${C}/notify/admin/orgs`, { token: admin.token, headers: { "x-totp-code": admin.code() }, body: { name: "Panchayat Raj " + crypto.randomBytes(2).toString("hex"), kind: "department", letter_ref: "GO/2026/18", email_domain: "revenue.ap.gov.in", contact: "pio@revenue.ap.gov.in" } });
}

/** A tiny valid JPEG container made here: no photograph of anything. */
const seg = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0")), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(100, 0x11), Buffer.from([0xff, 0xd9])]);

export async function filesJourney(ask: Asker, issueId: string): Promise<void> {
  const person = await holder(), admin = await mkAdmin();
  await ask(`PUT ${C}/identity/photo`, { token: person.token, raw: { type: "image/jpeg", bytes: jpeg() } });
  await ask(`GET ${C}/identity/photo`, { token: person.token });
  const media = await ask(`POST ${C}/issues/media`, { token: person.token, body: { data_base64: jpeg().toString("base64") } });
  if (media.json.id) await ask(`GET ${C}/issues/media/:id`, { token: person.token, params: { id: String(media.json.id) } });
  const letter = await ask(`POST ${C}/issues/media`, { token: person.token, body: { data_base64: jpeg().toString("base64") } });
  const applied = await ask(`POST ${C}/officers/applications`, { token: person.token, body: { full_name: "Invented Applicant", department: "Rural Water Supply", designation: "Assistant", official_email: "invented.applicant@ap.gov.in", letter_ref: "media:" + letter.json.id } });
  await ask(`GET ${C}/officers/applications/mine`, { token: person.token });
  await ask(`GET ${C}/officers/admin/queue`, { token: admin.token });
  if (applied.json.id) await ask(`GET ${C}/officers/admin/applications/:id/letter`, { token: admin.token, params: { id: String(applied.json.id) } });

  const rep = await holder("politician");
  const at = { id: issueId };
  await ask(`POST ${C}/representatives/issues/:id/reply`, { token: rep.token, params: at, body: { text: "We have asked the department to restore the water supply and will follow up this week.", scheme_tags: ["jal_jeevan"] } });
  await ask(`GET ${C}/representatives/issues/:id/reply/mine`, { token: rep.token, params: at });
  setGrievanceAdapter(new MockGrievanceAdapter());
  try {
    await ask(`POST ${C}/representatives/issues/:id/grievance`, { token: rep.token, params: at, body: {} });
    await ask(`GET ${C}/representatives/issues/:id/grievance`, { token: rep.token, params: at });
  } finally { setGrievanceAdapter(null); }

  const eci = await holder("eci_liaison");
  const overview = await ask(`GET ${C}/eci/overview`, { token: eci.token });
  const stream = overview.json.streams?.[0]?.id;
  if (stream) {
    await ask(`PATCH ${C}/eci/streams/:id`, { token: eci.token, params: { id: String(stream) }, body: { note: "Invented note for the contract test", progress: 10 } });
    await ask(`GET ${C}/eci/streams/:id/log`, { token: eci.token, params: { id: String(stream) } });
  }
  await ask(`GET ${C}/surveys/quota`, { token: admin.token, query: "topic_class=issue_service" });
}

export async function publicRequestsJourney(ask: Asker): Promise<void> {
  const admin = await mkAdmin();
  await ask("POST /api/v1/people/requests", { body: { kind: "correction", reason: "An invented correction request for the contract test", page: "/people" } });
  const list = await ask("GET /api/v1/people/admin/requests", { token: admin.token });
  const request = list.json.requests?.[0]?.id;
  if (request) await ask("POST /api/v1/people/admin/requests/:id/resolve", { token: admin.token, headers: codeHeaders(admin.token), params: { id: String(request) }, body: { status: "rejected", note: "invented" } });
  const meta = { state: "AP", acNo: 1, consent: true, relationship: "candidate", claimedName: "Invented Person", holder: "Invented Holder", contact: "invented@example.org" };
  const sent = await ask("POST /api/v1/photos/submissions", { raw: { type: "image/jpeg", bytes: jpeg() }, headers: { "x-photo-meta": Buffer.from(JSON.stringify(meta)).toString("base64") } });
  await ask("GET /api/v1/photos/admin/submissions", { token: admin.token });
  const id = sent.json.id;
  if (id) await ask("GET /api/v1/photos/admin/submissions/:id/file", { token: admin.token, params: { id: String(id) } });
}
