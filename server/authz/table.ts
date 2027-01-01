/**
 * Who may call each route (S-263). Data, not enforcement: the checks stay where they are in each router, and this table says what they do TODAY.
 * tests/authz/ compares it with the running app (a route without a label, or a label without a route, fails) and probes the refusals.
 * Labels flow into docs/backend/openapi.routes.yaml as `x-auth`. Changing a label never changes who may call anything.
 *
 *   public            no session needed (a route may still ask for its own proof: a one-time code, a receipt code, a blind credential)
 *   member            any signed-in session; ownership and state rules are inside the route
 *   role:a|b[+scope]  a signed-in person holding one of the roles; `+scope` = the grant (area, department, or creator) must also reach the item
 *   admin             the admin role
 *   admin+mfa         the admin role and a current second factor on the request
 *   webhook           a provider callback authenticated by signature or source address, no session
 */
export type RoleLabel = `role:${string}`;
export type AuthLabel = "public" | "member" | "admin" | "admin+mfa" | "webhook" | RoleLabel;
export interface Rule { auth: AuthLabel; note?: string }

type Entry = AuthLabel | [AuthLabel, string];
const rules = new Map<string, Rule>();
function at(base: string, entries: Record<string, Entry>): void {
  for (const [k, v] of Object.entries(entries)) {
    const [method, p] = k.split(" ");
    const key = `${method} ${(base + (p === "/" ? "" : p)) || "/"}`;
    if (rules.has(key)) throw new Error(`authorisation table lists ${key} twice`);
    rules.set(key, Array.isArray(v) ? { auth: v[0], note: v[1] } : { auth: v });
  }
}

const CIVIC = "/api/v1/civic";
const MOD: AuthLabel = "role:moderator|admin";
const PANEL: AuthLabel = "role:admin|survey_panel";
const CREATOR: AuthLabel = "role:politician|officer|journalist|admin";
const ASSIST_STAFF: AuthLabel = "role:assist_coordinator|assist_reviewer|admin+scope";
const ASSIST_NOTE = "the whole assisted router answers 404 assisted_disabled unless the feature is switched on";

/* ---------------- operations, static files, removed endpoints ---------------- */

at("", {
  "GET /healthz": "public", "GET /readyz": "public",
  "GET /metrics": ["public", "network restricted: loopback without X-Forwarded-For, or METRICS_TOKEN; otherwise 404"],
  "GET /basemap/ap-tg.pmtiles": "public", "GET /api/v1/degraded": "public",
  "GET /api-docs": ["public", "the API reference (S-309): read-only, built from the checked-in contract files; answers 404 unless API_DOCS_ENABLED=1"], "GET /api-docs/openapi.json": "public", "GET /api-docs/api-docs.css": "public", "GET /api-docs/api-docs.js": "public",
  "ALL /api/admin": ["public", "removed endpoint: always 404"], "ALL /api/admin/*": ["public", "removed endpoint: always 404"], "ALL /api/send-otp": ["public", "removed endpoint: always 404"],
});

/* ---------------- public data ---------------- */

at("/api/v1", {
  "GET /analytics/candidates/:state": "public", "GET /analytics/compare/:state": "public", "GET /analytics/panchayat/:state": "public",
  "GET /analytics/panchayat/:state/trends": "public", "GET /analytics/panchayat/:state/constituency/:acNo": "public", "GET /analytics/panchayat/:state/units": "public", "GET /analytics/parties/:state": "public",
  "GET /byelections": "public", "GET /census/:state/districts": "public", "GET /constituencies/:state/:acNo": "public",
  "GET /contestants": "public", "GET /contestants/:id": "public", "GET /data-freshness": "public", "GET /data-status": "public",
  "GET /data-status/admin": "admin", "GET /election-window": "public",
  "GET /elections": "public", "GET /elections/:state/forecast": "public", "GET /elections/:state/marginal": "public", "GET /elections/:state/split-voting": "public",
  "GET /elections/:state/summary": "public", "GET /elections/:state/swing": "public", "GET /elections/:state/turnout": "public", "GET /electors/:state": "public",
  "GET /geo/:state/:file(ac|pc|district|mandal).geojson": "public", "GET /geo/:state/places.json": "public", "GET /geo/:state/places/:level/:code": "public",
  "GET /geo/:state/polling-stations": "public", "GET /geo/:state/search": "public", "GET /geo/:state/units": "public", "GET /geo/:state/village-labels.json": "public",
  "GET /geo/:state/village-points": "public", "GET /geo/:state/village-polygons": "public", "GET /health": "public",
  "GET /history/:state": "public", "GET /history/constituency/:state/:acNo": "public", "GET /history/datasets": "public", "GET /history/elections": "public",
  "GET /history/office-holders": "public", "GET /history/party/:id/seats-over-time": "public", "GET /history/revisions": "public",
  "GET /members/:state": "public", "GET /members/:state/:type/:acNo": "public", "GET /office-holders": "public", "GET /parties": "public", "GET /parties/:code": "public",
  "GET /party-switches": "public", "GET /states": "public",
  "GET /people/status": "public", "POST /people/requests": "public",
  "GET /people/admin/requests": "admin", "POST /people/admin/requests/:id/resolve": "admin+mfa", "POST /people/admin/takedowns": "admin+mfa",
  "GET /photos/:file": "public", "GET /photos/index.json": "public", "GET /photos/leaders.json": "public", "POST /photos/submissions": "public",
  "GET /photos/admin/submissions": "admin", "GET /photos/admin/submissions/:id/file": "admin", "POST /photos/admin/submissions/:id/decide": "admin+mfa",
  "GET /countday/:state/ac/:acNo": "public", "GET /countday/:state/index": "public", "GET /countday/:state/latest": "public", "GET /countday/:state/snapshots/:seq": "public", "GET /countday/keys": "public",
  "GET /countday/:state/review": "admin", "POST /countday/:state/review/:id/approve": ["admin+mfa", "two-person gate"], "POST /countday/:state/review/:id/reject": "admin+mfa",
});

/* ---------------- civic core ---------------- */

at(CIVIC, { "GET /degraded": "public", "GET /ops/jobs": "admin", "GET /ops/providers": "admin" });

at(`${CIVIC}/identity`, {
  "POST /signup/request": "public", "POST /signup/verify": "public", "POST /signup/email/request": "public", "POST /signup/email/verify": "public",
  "POST /login": "public", "POST /login/email": "public", "POST /activate": ["public", "needs the one-time code sent to the enrolled adult"],
  "POST /pin/recover": "public", "POST /pin/recover/request": "public", "POST /pin/recover/email": "public", "POST /pin/recover/email/request": "public",
  "POST /logout": "member", "GET /me": "member", "DELETE /me": "member", "GET /sessions": "member", "DELETE /sessions/:id": "member", "POST /sessions/:id/revoke": "member",
  "POST /pin/change": "member", "POST /residence": "member", "POST /phone/add": "member", "GET /photo": "member", "PUT /photo": "member", "DELETE /photo": "member",
  "POST /sim/link": "member", "GET /sim/members": "member",
  "GET /attest/requests": "role:volunteer", "POST /attest": "role:volunteer",
  "POST /volunteer/enrol": "role:volunteer", "GET /volunteer/enrolments": "role:volunteer", "GET /volunteer/rechecks": "role:volunteer",
  "POST /volunteer/enrolments/:id/cancel": ["member", "only the volunteer who made the pending enrolment; anyone else gets 404"],
  "POST /volunteer/rechecks/:id/result": "role:volunteer+scope",
});

at(`${CIVIC}/households`, {
  "GET /notices/:purpose": "public", "GET /grievance-officer": "public", "GET /invites/:inviteId/notice": ["public", "the invite id is the secret"],
  "POST /consents": "member", "POST /": "member", "DELETE /": ["member", "household head only"], "GET /mine": "member",
  "POST /members/invite": ["member", "household head only"], "DELETE /members/:id": ["member", "head, or the member leaving"],
  "POST /invites/accept": "member", "POST /invites/decline": "member", "POST /invites/report-not-agreed": "member", "POST /dependents": ["member", "household head only"],
  "POST /transfer-head": ["member", "household head only"], "POST /transfer-head/accept": "member", "POST /transfer-head/decline": "member", "POST /transfer-head/cancel": ["member", "household head only"],
  "POST /volunteer/enrol": "role:volunteer",
});

at(`${CIVIC}/geo`, {
  "GET /search": "public", "GET /village/:lgd/constituency": "public", "GET /units/:lgd": "public",
  "GET /hamlets/review": MOD, "POST /hamlets/:id/approve": MOD, "POST /hamlets/:id/reject": MOD,
});

at(`${CIVIC}/issues`, {
  "GET /": "public", "GET /feed": "public", "GET /categories": "public", "GET /export": "public", "GET /:id": "public",
  "GET /metrics": ["public", "department level only; ?level=officer needs the officer role covering the unit"],
  "POST /": "member", "POST /media": "member", "GET /media/:id": ["member", "owner, or anyone when the file is on a visible issue"],
  "GET /mine": "member", "GET /mine/:id": "member", "POST /:id/me-too": "member", "POST /:id/confirm": ["member", "only a sampled confirmer"], "POST /:id/appeal": ["member", "the reporter of a moderated issue"],
  "POST /:id/transition": "role:officer+scope", "POST /:id/rebuttal": "role:officer+scope", "GET /officer/queue": "role:officer+scope",
  "POST /:id/moderate": MOD, "POST /:id/escalate": MOD,
  "GET /moderation/queue": MOD, "GET /moderation/metrics": MOD, "GET /moderation/lexicon": MOD, "POST /moderation/lexicon": MOD, "POST /moderation/lexicon/:id/review": MOD,
  "GET /moderation/lexicon/changes": MOD, "POST /moderation/lexicon/changes": MOD, "POST /moderation/lexicon/changes/:id/review": MOD,
});

at(`${CIVIC}/channels`, {
  "POST /missed-call": ["webhook", "unsigned calls are accepted outside production when no secret or address list is configured"],
  "POST /ivr": "webhook", "POST /voice-note": "webhook", "POST /sms-receipt": ["webhook", "503 until a SMS provider is installed"],
});

at(`${CIVIC}/scope`, {
  "GET /me": "member", "GET /units": "role:politician|officer|journalist|admin+scope", "GET /issues/summary": "role:politician|officer|journalist|admin+scope",
  "GET /surveys/summary": "role:politician|officer|journalist|eci_liaison|admin+scope", "GET /audit/summary": "role:eci_liaison|admin", "GET /export": "role:journalist",
});

at(`${CIVIC}/admin`, {
  "GET /me": "member", "POST /mfa/enrol": "admin", "POST /mfa/confirm": "admin", "POST /mfa/verify": "admin",
  "GET /roles": "admin", "GET /roles/requests": "admin", "GET /role-requests": "admin",
  "POST /roles/requests": "admin+mfa", "POST /role-requests": "admin+mfa",
  "POST /roles/requests/:id/approve": "admin+mfa", "POST /role-requests/:id/approve": "admin+mfa", "POST /roles/requests/:id/reject": "admin+mfa", "POST /role-requests/:id/reject": "admin+mfa",
  "GET /breakglass/requests": "admin", "POST /breakglass/requests": "admin+mfa", "POST /breakglass/requests/:id/approve": "admin+mfa",
  "POST /breakglass/requests/:id/deny": "admin+mfa", "POST /breakglass/requests/:id/export": "admin+mfa",
});

at(`${CIVIC}/audit`, { "GET /head": "public", "GET /summary": "public", "GET /entries": "public", "GET /verify": "public" });

at(`${CIVIC}/broadcast`, {
  "GET /pending": "member", "POST /:id/answer": "member",
  "GET /admin": "admin", "POST /admin": "admin+mfa", "GET /admin/:id/results": "admin", "POST /admin/:id/close": "admin+mfa",
});

at(`${CIVIC}/videocast`, {
  "GET /": "member", "POST /:id/view": "member",
  "GET /admin": "admin", "POST /admin": "admin+mfa", "POST /admin/:id/approve": "admin+mfa", "POST /admin/:id/reject": "admin+mfa", "POST /admin/:id/recall": "admin+mfa",
  "GET /admin/windows": "admin", "POST /admin/windows": "admin+mfa", "POST /admin/windows/:id/end": "admin+mfa",
});

at(`${CIVIC}/media`, {
  "GET /news": "public", "GET /watch": "public", "GET /videos": "member", "GET /live": "public", "GET /preview": "public", "POST /click": "public", "POST /report": "member",
  "GET /admin/sources": "admin", "POST /admin/sources": "admin+mfa", "POST /admin/videos": "admin+mfa", "POST /admin/sources/:id/permission": "admin+mfa", "POST /admin/sources/:id/stream": "admin+mfa",
  "POST /admin/sources/:id/enable": "admin+mfa", "POST /admin/sources/:id/disable": "admin+mfa", "POST /admin/sources/:id/refresh": "admin+mfa", "POST /admin/sources/:id/check": "admin+mfa",
  "GET /admin/reports": "admin", "POST /admin/reports/:id/resolve": "admin+mfa", "GET /admin/numbers": "admin",
});

/** Media storage (S-258, S-261, S-269, server/media/router.ts): every route answers like an unknown path unless MEDIA_UPLOADS_ENABLED=1. */
const UPLOADS_NOTE = "answers 404 unless MEDIA_UPLOADS_ENABLED=1";
at(`${CIVIC}/media`, {
  "POST /uploads": ["member", UPLOADS_NOTE], "POST /uploads/:uploadId/complete": ["member", "only the uploader; " + UPLOADS_NOTE], "POST /uploads/:uploadId/abort": ["member", "only the uploader; same access as complete"],
  "PUT /blob": ["public", "the signed upload URL is the authority, no session; " + UPLOADS_NOTE],
  "GET /blob": ["public", "the signed download link is the authority, public objects only; " + UPLOADS_NOTE],
  "GET /:mediaId": ["member", "owner, an administrator or reviewer, or anyone for a ready public object; " + UPLOADS_NOTE],
  "GET /:mediaId/content": ["public", "a ready public object needs no session; a private one needs a session and the right to read it; " + UPLOADS_NOTE],
  "DELETE /:mediaId": ["member", "owner or administrator; " + UPLOADS_NOTE],
  "GET /admin/usage": ["admin", "signed in, then the administrator check is inside the handler; " + UPLOADS_NOTE],
  "GET /admin/library-videos": ["admin", UPLOADS_NOTE], "GET /admin/videos/:videoId/transcode": ["admin", UPLOADS_NOTE],
  "POST /admin/library-videos": ["admin+mfa", UPLOADS_NOTE], "POST /admin/library-videos/:videoId/replace": ["admin+mfa", UPLOADS_NOTE],
  "POST /admin/library-videos/:videoId/takedown": ["admin+mfa", UPLOADS_NOTE],
});

/** Video for members (S-260, server/media/videoServe.ts): every route answers like an unknown path unless MEDIA_VIDEO_SERVING=1. */
const SERVING_NOTE = "answers 404 unless MEDIA_VIDEO_SERVING=1";
at(`${CIVIC}/media`, {
  "GET /play/:token/:videoId/:name": ["public", "the signed address is the authority, live items only; " + SERVING_NOTE],
  "GET /play/:token/:videoId/:label/:name": ["public", "the signed address is the authority, live items only; " + SERVING_NOTE],
  "GET /admin/videos/:videoId/captions": ["admin", SERVING_NOTE],
  "PUT /admin/videos/:videoId/captions/:lang": ["admin+mfa", SERVING_NOTE], "DELETE /admin/videos/:videoId/captions/:lang": ["admin+mfa", SERVING_NOTE],
});

/** Personal document vault (server/civic/vault): ciphertext only, each person their own; every route answers 404 unless VAULT_ENABLED=1. */
const VAULT_NOTE = "the caller's own rows only; answers 404 unless VAULT_ENABLED=1";
at(`${CIVIC}/vault`, {
  "GET /": ["member", VAULT_NOTE], "PUT /key": ["member", VAULT_NOTE], "PUT /docs/:kind": ["member", VAULT_NOTE],
  "GET /docs/:kind": ["member", VAULT_NOTE], "DELETE /docs/:kind": ["member", VAULT_NOTE], "DELETE /": ["member", VAULT_NOTE],
});

at(`${CIVIC}/officers`, {
  "GET /domains": "public", "POST /applications": "member", "GET /applications/mine": "member", "POST /applications/:id/email/resend": "member",
  "POST /applications/:id/email/confirm": "member", "POST /applications/:id/withdraw": "member",
  "GET /admin/queue": "admin", "GET /admin/applications/:id/letter": "admin", "POST /admin/applications/:id/verify": "admin+mfa", "POST /admin/applications/:id/reject": "admin+mfa",
});

at(`${CIVIC}/representatives`, {
  "GET /schemes": "public",
  "POST /issues/:id/reply": "role:politician+scope", "POST /issues/:id/reply/revise": "role:politician+scope",
  "GET /issues/:id/reply/mine": ["member", "the author of the reply; anyone else gets 404"],
  "POST /issues/:id/grievance": "role:politician+scope", "GET /issues/:id/grievance": "role:politician+scope",
  "GET /moderation/queue": MOD, "POST /replies/:id/review": MOD,
});

at(`${CIVIC}/assisted`, {
  "GET /segment": ["public", ASSIST_NOTE], "POST /receipts/status": ["public", "paper receipt code"], "POST /receipts/delete": ["public", "paper receipt code"], "POST /receipts/report": ["public", "paper receipt code"],
  "GET /my-pair": "role:volunteer", "POST /records": ["role:volunteer+scope", "both assistants of a formed pair signed in on the same request"],
  "POST /pairs": "role:assist_coordinator+scope", "GET /pairs": ASSIST_STAFF, "POST /pairs/:id/suspend": ASSIST_STAFF,
  "POST /pairs/:id/reinstate": "role:assist_coordinator|admin+scope", "GET /pairs/:id/records": "role:assist_coordinator|admin+scope",
  "GET /rechecks": "role:assist_reviewer+scope", "POST /rechecks/:id": "role:assist_reviewer+scope",
  "POST /areas/:lgd/suspend": ASSIST_STAFF, "POST /areas/:lgd/resume": ASSIST_STAFF, "GET /areas/holds": ASSIST_STAFF, "GET /alerts": ASSIST_STAFF,
  "POST /delete-requests": "role:assist_coordinator|assist_reviewer+scope",
  "GET /delete-requests": ["member", "no role refusal: the list is filtered to the caller's villages, so others get an empty list"],
  "POST /delete-requests/:id/approve": ASSIST_STAFF, "POST /delete-requests/:id/reject": ASSIST_STAFF,
  "GET /switch": "admin", "POST /switch/requests": "admin+mfa", "POST /switch/requests/:id/approve": "admin+mfa", "POST /switch/requests/:id/reject": "admin+mfa",
  "POST /pairs/:id/reinstate-request": "admin+mfa",
});

at(`${CIVIC}/notify`, {
  "GET /keys": "public", "GET /block-log": "public", "GET /policy": "public", "GET /templates": "public", "GET /status": "public", "GET /senders": "public", "GET /senders/:org_id/log": "public",
  "GET /prefs": "member", "PUT /prefs": "member", "POST /unsubscribe": "member", "GET /antiphish": "member", "PUT /antiphish": "member",
  "GET /devices": "member", "POST /devices": "member", "DELETE /devices": "member", "GET /inbox": "member", "POST /inbox/:id/read": "member",
  "GET /sender/me": "member",
  "POST /webauthn/register/options": ["member", "approved sender only"], "POST /webauthn/register/verify": ["member", "approved sender only"],
  "GET /messages": ["member", "a sender sees their organisations' messages; others get an empty list"], "POST /messages": ["member", "approved sender of a verified organisation"],
  "POST /messages/lint": ["member", "approved sender only"], "GET /messages/:id": ["member", "sender of that organisation"], "POST /messages/:id/challenge": ["member", "sender of that organisation"],
  "POST /messages/:id/approve": ["member", "a different approved sender with a security key"], "POST /messages/:id/send": ["member", "approved sender with a security key"], "POST /messages/:id/cancel": ["member", "sender of that organisation"],
  "GET /admin/orgs": "admin", "GET /admin/people": "admin", "GET /admin/credentials": "admin", "GET /admin/senders": "admin", "GET /admin/kill": "admin",
  "POST /admin/orgs": "admin+mfa", "POST /admin/orgs/:id/verify": "admin+mfa", "POST /admin/orgs/:id/reject": "admin+mfa", "POST /admin/senders": "admin+mfa",
  "POST /admin/senders/:id/approve": "admin+mfa", "POST /admin/senders/:id/reject": "admin+mfa", "POST /admin/senders/:id/revoke": "admin+mfa", "POST /admin/credentials/:id/revoke": "admin+mfa",
  "POST /admin/kill": "admin+mfa", "POST /admin/kill/:id/release-request": "admin+mfa", "POST /admin/kill/:id/release-approve": "admin+mfa",
});

at(`${CIVIC}/eci`, Object.fromEntries([
  "GET /overview", "PATCH /streams/:id", "GET /streams/:id/log", "GET /requirements", "POST /requirements", "PATCH /requirements/:id",
  "GET /budget", "POST /budget", "PATCH /budget/:id", "GET /schedule", "POST /schedule", "PATCH /schedule/:id", "GET /history",
].map((k) => [k, "role:eci_liaison|admin" as const])));

at(`${CIVIC}/consultations`, {
  "GET /": "public", "GET /:id": "public", "GET /:id/clauses/:n": "public", "GET /:id/versions/:n": "public", "GET /:id/log": "public",
  "GET /:id/figures": "public", "GET /:id/comments": "public", "GET /:id/closing-report": "public", "GET /:id/clauses/:n/audio/:group": "public",
  "GET /mine": "role:officer|admin", "POST /": "role:officer|admin",
  "PATCH /:id": ["member", "owner only"], "POST /:id/submit": ["member", "owner only"], "POST /:id/publish": ["member", "owner only"], "POST /:id/close": ["member", "owner only"],
  "POST /:id/corrections": ["member", "owner only"], "POST /:id/complete": ["member", "owner only"], "POST /:id/audio/upload": ["member", "owner only"],
  "GET /:id/corrections": ["member", "owner, admin, the department's officer or a panel member"],
  "POST /:id/feedback": "member", "GET /:id/mine": "member",
  "POST /:id/panel/review": PANEL, "POST /:id/audio/review": PANEL, "POST /:id/closing-report/publish": PANEL,
  "GET /:id/comments/held": MOD, "POST /:id/comments/:fid/moderate": MOD,
  "GET /:id/analyst": "role:admin|officer|moderator|survey_panel+scope", "POST /:id/review/comments": "role:admin|officer|moderator|survey_panel+scope",
  "POST /:id/review/run": "role:admin|officer|moderator|survey_panel+scope", "POST /:id/themes": "role:admin|officer|moderator|survey_panel+scope",
  "GET /:id/closing-report/preview": "role:admin|officer|moderator|survey_panel+scope", "POST /:id/closing-report/responses": "role:officer+scope",
});

at(`${CIVIC}/survey-admin`, { "GET /responses": "admin" });

at(`${CIVIC}/surveys`, {
  "GET /": "public", "GET /registry/log": "public", "GET /:id": "public", "GET /:id/versions/:n": "public",
  "GET /:id/results": "public", "GET /:id/results/method": "public", "GET /:id/credential/key": "public",
  "POST /:id/respond": ["public", "blind-signed credential in the body; the route deliberately reads no session"],
  "GET /:id/credential/eligibility": "member", "POST /:id/credential/request": "member",
  "GET /mine": CREATOR, "GET /quota": CREATOR, "POST /": CREATOR,
  "PATCH /:id": ["member", "creator only"], "POST /:id/submit": ["member", "creator only"], "POST /:id/open": ["member", "creator only"],
  "POST /:id/cancel": ["member", "creator, or an admin"], "POST /:id/close": ["member", "creator, or an admin"],
  "POST /:id/panel/review": PANEL,
});

/* ---------------- development and test only: never mounted in production ---------------- */

at(`${CIVIC}/demo`, { "GET /personas": ["public", "development only (CIVIC_DEMO_PERSONAS=1)"], "POST /login": ["public", "development only (CIVIC_DEMO_PERSONAS=1)"] });
at(`${CIVIC}/e2e`, { "POST /person": ["public", "browser tests only (CIVIC_E2E_SEED=1)"], "POST /notify/org": ["public", "browser tests only (CIVIC_E2E_SEED=1)"], "POST /notify/sender": ["public", "browser tests only (CIVIC_E2E_SEED=1)"] });

export const AUTHZ: ReadonlyMap<string, Rule> = rules;
export const ruleFor = (method: string, path: string): Rule | undefined => rules.get(`${method} ${path}`);

/** Routes that exist only outside production, and the switch that mounts them. */
export const devOnly = (path: string): "dev" | "e2e" | null => (path.startsWith(`${CIVIC}/demo/`) ? "dev" : path.startsWith(`${CIVIC}/e2e/`) ? "e2e" : null);

export interface ParsedLabel { kind: "public" | "member" | "role" | "admin" | "admin+mfa" | "webhook"; roles: string[]; scoped: boolean }
export function parseLabel(label: AuthLabel): ParsedLabel {
  if (!label.startsWith("role:")) return { kind: label as ParsedLabel["kind"], roles: label.startsWith("admin") ? ["admin"] : [], scoped: false };
  const scoped = label.endsWith("+scope");
  return { kind: "role", roles: label.slice(5, scoped ? -6 : undefined).split("|"), scoped };
}
