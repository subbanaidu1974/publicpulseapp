# API reference

Generated from the contract by `npm run backend:reference` (scripts/api-reference.ts). Do not edit by hand. It is a repository file, not a published site.

405 operations (0 planned, not built yet). Error body of every route: `{error, code, message, request_id}`. Lists that page return `next_cursor`; pass it back as `cursor`. Writes that can be retried take an `Idempotency-Key` header. The full machine-readable contract, with the response shapes, is `docs/backend/openapi.yaml` plus `openapi.routes.yaml`.

## Admin and audit

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/admin/breakglass/requests` | admin | 200, 4XX |
| POST | `/civic/admin/breakglass/requests` | admin+mfa | 201, 4XX |
| POST | `/civic/admin/breakglass/requests/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/admin/breakglass/requests/{id}/deny` | admin+mfa | 200, 4XX |
| POST | `/civic/admin/breakglass/requests/{id}/export` | admin+mfa | 200, 4XX |
| GET | `/civic/admin/me` | member | 200, 4XX |
| POST | `/civic/admin/mfa/confirm` | admin | 200, 4XX |
| POST | `/civic/admin/mfa/enrol` | admin | 201, 4XX |
| POST | `/civic/admin/mfa/verify` | admin | 200, 4XX |
| GET | `/civic/admin/role-requests` | admin | 200, 4XX |
| POST | `/civic/admin/role-requests` | admin+mfa | 201, 4XX |
| POST | `/civic/admin/role-requests/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/admin/role-requests/{id}/reject` | admin+mfa | 200, 4XX |
| GET | `/civic/admin/roles` | admin | 200, 4XX |
| GET | `/civic/admin/roles/requests` | admin | 200, 4XX |
| POST | `/civic/admin/roles/requests` | admin+mfa | 201, 4XX |
| POST | `/civic/admin/roles/requests/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/admin/roles/requests/{id}/reject` | admin+mfa | 200, 4XX |
| GET | `/civic/audit/entries` | public | 200, 4XX |
| GET | `/civic/audit/head` | public | 200, 4XX |
| GET | `/civic/audit/summary` | public | 200, 4XX |
| GET | `/civic/audit/verify` | public | 200, 4XX |

## Assisted participation

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/assisted/alerts` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/areas/{lgd}/resume` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/areas/{lgd}/suspend` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| GET | `/civic/assisted/areas/holds` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| GET | `/civic/assisted/delete-requests` | member | 200, 4XX |
| POST | `/civic/assisted/delete-requests` | role:assist_coordinator\|assist_reviewer+scope | 201, 4XX |
| POST | `/civic/assisted/delete-requests/{id}/approve` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/delete-requests/{id}/reject` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| GET | `/civic/assisted/my-pair` | role:volunteer | 200, 4XX |
| GET | `/civic/assisted/pairs` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/pairs` | role:assist_coordinator+scope | 201, 4XX |
| GET | `/civic/assisted/pairs/{id}/records` | role:assist_coordinator\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/pairs/{id}/reinstate` | role:assist_coordinator\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/pairs/{id}/reinstate-request` | admin+mfa | 201, 4XX |
| POST | `/civic/assisted/pairs/{id}/suspend` | role:assist_coordinator\|assist_reviewer\|admin+scope | 200, 4XX |
| POST | `/civic/assisted/receipts/delete` | public | 200, 4XX |
| POST | `/civic/assisted/receipts/report` | public | 200, 4XX |
| POST | `/civic/assisted/receipts/status` | public | 200, 4XX |
| GET | `/civic/assisted/rechecks` | role:assist_reviewer+scope | 200, 4XX |
| POST | `/civic/assisted/rechecks/{id}` | role:assist_reviewer+scope | 200, 4XX |
| POST | `/civic/assisted/records` | role:volunteer+scope | 201, 4XX |
| GET | `/civic/assisted/segment` | public | 200, 4XX |
| GET | `/civic/assisted/switch` | admin | 200, 4XX |
| POST | `/civic/assisted/switch/requests` | admin+mfa | 201, 4XX |
| POST | `/civic/assisted/switch/requests/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/assisted/switch/requests/{id}/reject` | admin+mfa | 200, 4XX |

## Bill consultations

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/consultations` | public | 200, 4XX |
| POST | `/civic/consultations` | role:officer\|admin | 201, 4XX |
| GET | `/civic/consultations/{id}` | public | 200, 4XX |
| PATCH | `/civic/consultations/{id}` | member | 200, 4XX |
| GET | `/civic/consultations/{id}/analyst` | role:admin\|officer\|moderator\|survey_panel+scope | 200, 4XX |
| POST | `/civic/consultations/{id}/audio/review` | role:admin\|survey_panel | 200, 4XX |
| POST | `/civic/consultations/{id}/audio/upload` | member | 201, 4XX |
| GET | `/civic/consultations/{id}/clauses/{n}` | public | 200, 4XX |
| GET | `/civic/consultations/{id}/clauses/{n}/audio/{group}` | public | 200, 4XX |
| POST | `/civic/consultations/{id}/close` | member | 200, 4XX |
| GET | `/civic/consultations/{id}/closing-report` | public | 200, 4XX |
| GET | `/civic/consultations/{id}/closing-report/preview` | role:admin\|officer\|moderator\|survey_panel+scope | 200, 4XX |
| POST | `/civic/consultations/{id}/closing-report/publish` | role:admin\|survey_panel | 200, 4XX |
| POST | `/civic/consultations/{id}/closing-report/responses` | role:officer+scope | 200, 4XX |
| GET | `/civic/consultations/{id}/comments` | public | 200, 4XX |
| POST | `/civic/consultations/{id}/comments/{fid}/moderate` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/consultations/{id}/comments/held` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/consultations/{id}/complete` | member | 200, 4XX |
| GET | `/civic/consultations/{id}/corrections` | member | 200, 4XX |
| POST | `/civic/consultations/{id}/corrections` | member | 201, 4XX |
| POST | `/civic/consultations/{id}/feedback` | member | 201, 4XX |
| GET | `/civic/consultations/{id}/figures` | public | 200, 4XX |
| GET | `/civic/consultations/{id}/log` | public | 200, 4XX |
| GET | `/civic/consultations/{id}/mine` | member | 200, 4XX |
| POST | `/civic/consultations/{id}/panel/review` | role:admin\|survey_panel | 200, 4XX |
| POST | `/civic/consultations/{id}/publish` | member | 200, 4XX |
| POST | `/civic/consultations/{id}/review/comments` | role:admin\|officer\|moderator\|survey_panel+scope | 200, 4XX |
| POST | `/civic/consultations/{id}/review/run` | role:admin\|officer\|moderator\|survey_panel+scope | 200, 4XX |
| POST | `/civic/consultations/{id}/submit` | member | 200, 4XX |
| POST | `/civic/consultations/{id}/themes` | role:admin\|officer\|moderator\|survey_panel+scope | 201, 4XX |
| GET | `/civic/consultations/{id}/versions/{n}` | public | 200, 4XX |
| GET | `/civic/consultations/mine` | role:officer\|admin | 200, 4XX |

## Broadcast polls

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/broadcast/{id}/answer` | member | 200, 4XX |
| GET | `/civic/broadcast/admin` | admin | 200, 4XX |
| POST | `/civic/broadcast/admin` | admin+mfa | 201, 4XX |
| POST | `/civic/broadcast/admin/{id}/close` | admin+mfa | 200, 4XX |
| GET | `/civic/broadcast/admin/{id}/results` | admin | 200, 4XX |
| GET | `/civic/broadcast/pending` | member | 200, 4XX |

## demo.ts

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/demo/login` | public | 200, 4XX |
| GET | `/civic/demo/personas` | public | 200, 4XX |

## e2e-seed.ts

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/e2e/notify/org` | public | 200, 4XX |
| POST | `/civic/e2e/notify/sender` | public | 200, 4XX |
| POST | `/civic/e2e/person` | public | 200, 4XX |

## Election commission officer board

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/eci/budget` | role:eci_liaison\|admin | 200, 4XX |
| POST | `/civic/eci/budget` | role:eci_liaison\|admin | 201, 4XX |
| PATCH | `/civic/eci/budget/{id}` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/eci/history` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/eci/overview` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/eci/requirements` | role:eci_liaison\|admin | 200, 4XX |
| POST | `/civic/eci/requirements` | role:eci_liaison\|admin | 201, 4XX |
| PATCH | `/civic/eci/requirements/{id}` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/eci/schedule` | role:eci_liaison\|admin | 200, 4XX |
| POST | `/civic/eci/schedule` | role:eci_liaison\|admin | 201, 4XX |
| PATCH | `/civic/eci/schedule/{id}` | role:eci_liaison\|admin | 200, 4XX |
| PATCH | `/civic/eci/streams/{id}` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/eci/streams/{id}/log` | role:eci_liaison\|admin | 200, 4XX |

## Geography

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/geo/hamlets/{id}/approve` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/geo/hamlets/{id}/reject` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/geo/hamlets/review` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/geo/search` | public | 200, 4XX |
| GET | `/civic/geo/units/{lgd}` | public | 200, 4XX |
| GET | `/civic/geo/village/{lgd}/constituency` | public | 200, 4XX |

## Government notifications

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/notify/admin/credentials` | admin | 200, 4XX |
| POST | `/civic/notify/admin/credentials/{id}/revoke` | admin+mfa | 200, 4XX |
| GET | `/civic/notify/admin/kill` | admin | 200, 4XX |
| POST | `/civic/notify/admin/kill` | admin+mfa | 201, 4XX |
| POST | `/civic/notify/admin/kill/{id}/release-approve` | admin+mfa | 200, 4XX |
| POST | `/civic/notify/admin/kill/{id}/release-request` | admin+mfa | 200, 4XX |
| GET | `/civic/notify/admin/orgs` | admin | 200, 4XX |
| POST | `/civic/notify/admin/orgs` | admin+mfa | 201, 4XX |
| POST | `/civic/notify/admin/orgs/{id}/reject` | admin+mfa | 200, 4XX |
| POST | `/civic/notify/admin/orgs/{id}/verify` | admin+mfa | 200, 4XX |
| GET | `/civic/notify/admin/people` | admin | 200, 4XX |
| GET | `/civic/notify/admin/senders` | admin | 200, 4XX |
| POST | `/civic/notify/admin/senders` | admin+mfa | 201, 4XX |
| POST | `/civic/notify/admin/senders/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/notify/admin/senders/{id}/reject` | admin+mfa | 200, 4XX |
| POST | `/civic/notify/admin/senders/{id}/revoke` | admin+mfa | 200, 4XX |
| GET | `/civic/notify/antiphish` | member | 200, 4XX |
| PUT | `/civic/notify/antiphish` | member | 200, 4XX |
| GET | `/civic/notify/block-log` | public | 200, 4XX |
| DELETE | `/civic/notify/devices` | member | 200, 4XX |
| GET | `/civic/notify/devices` | member | 200, 4XX |
| POST | `/civic/notify/devices` | member | 201, 4XX |
| GET | `/civic/notify/inbox` | member | 200, 4XX |
| POST | `/civic/notify/inbox/{id}/read` | member | 200, 4XX |
| GET | `/civic/notify/keys` | public | 200, 4XX |
| GET | `/civic/notify/messages` | member | 200, 4XX |
| POST | `/civic/notify/messages` | member | 201, 4XX |
| GET | `/civic/notify/messages/{id}` | member | 200, 4XX |
| POST | `/civic/notify/messages/{id}/approve` | member | 200, 4XX |
| POST | `/civic/notify/messages/{id}/cancel` | member | 200, 4XX |
| POST | `/civic/notify/messages/{id}/challenge` | member | 200, 4XX |
| POST | `/civic/notify/messages/{id}/send` | member | 200, 4XX |
| POST | `/civic/notify/messages/lint` | member | 200, 4XX |
| GET | `/civic/notify/policy` | public | 200, 4XX |
| GET | `/civic/notify/prefs` | member | 200, 4XX |
| PUT | `/civic/notify/prefs` | member | 200, 4XX |
| GET | `/civic/notify/sender/me` | member | 200, 4XX |
| GET | `/civic/notify/senders` | public | 200, 4XX |
| GET | `/civic/notify/senders/{org_id}/log` | public | 200, 4XX |
| GET | `/civic/notify/status` | public | 200, 4XX |
| GET | `/civic/notify/templates` | public | 200, 4XX |
| POST | `/civic/notify/unsubscribe` | member | 200, 4XX |
| POST | `/civic/notify/webauthn/register/options` | member | 200, 4XX |
| POST | `/civic/notify/webauthn/register/verify` | member | 201, 4XX |

## Households

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| DELETE | `/civic/households` | member | 200, 4XX |
| POST | `/civic/households` | member | 201, 4XX |
| POST | `/civic/households/consents` | member | 201, 4XX |
| POST | `/civic/households/dependents` | member | 201, 4XX |
| GET | `/civic/households/grievance-officer` | public | 200, 4XX |
| GET | `/civic/households/invites/{inviteId}/notice` | public | 200, 4XX |
| POST | `/civic/households/invites/accept` | member | 200, 4XX |
| POST | `/civic/households/invites/decline` | member | 200, 4XX |
| POST | `/civic/households/invites/report-not-agreed` | member | 200, 4XX |
| DELETE | `/civic/households/members/{id}` | member | 200, 4XX |
| POST | `/civic/households/members/invite` | member | 201, 4XX |
| GET | `/civic/households/mine` | member | 200, 4XX |
| GET | `/civic/households/notices/{purpose}` | public | 200, 4XX |
| POST | `/civic/households/transfer-head` | member | 202, 4XX |
| POST | `/civic/households/transfer-head/accept` | member | 200, 4XX |
| POST | `/civic/households/transfer-head/cancel` | member | 200, 4XX |
| POST | `/civic/households/transfer-head/decline` | member | 200, 4XX |
| POST | `/civic/households/volunteer/enrol` | role:volunteer | 201, 4XX |

## Identity and sessions

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/identity/activate` | public | 201, 4XX |
| POST | `/civic/identity/attest` | role:volunteer | 200, 4XX |
| GET | `/civic/identity/attest/requests` | role:volunteer | 200, 4XX |
| POST | `/civic/identity/login` | public | 200, 4XX |
| POST | `/civic/identity/login/email` | public | 200, 4XX |
| POST | `/civic/identity/logout` | member | 200, 4XX |
| DELETE | `/civic/identity/me` | member | 200, 4XX |
| GET | `/civic/identity/me` | member | 200, 4XX |
| POST | `/civic/identity/phone/add` | member | 200, 4XX |
| DELETE | `/civic/identity/photo` | member | 200, 4XX |
| GET | `/civic/identity/photo` | member | 200, 4XX |
| PUT | `/civic/identity/photo` | member | 200, 4XX |
| POST | `/civic/identity/pin/change` | member | 200, 4XX |
| POST | `/civic/identity/pin/recover` | public | 200, 4XX |
| POST | `/civic/identity/pin/recover/email` | public | 200, 4XX |
| POST | `/civic/identity/pin/recover/email/request` | public | 200, 4XX |
| POST | `/civic/identity/pin/recover/request` | public | 200, 4XX |
| POST | `/civic/identity/residence` | member | 200, 4XX |
| GET | `/civic/identity/sessions` | member | 200, 4XX |
| DELETE | `/civic/identity/sessions/{id}` | member | 200, 4XX |
| POST | `/civic/identity/sessions/{id}/revoke` | member | 200, 4XX |
| POST | `/civic/identity/signup/email/request` | public | 200, 4XX |
| POST | `/civic/identity/signup/email/verify` | public | 201, 4XX |
| POST | `/civic/identity/signup/request` | public | 200, 4XX |
| POST | `/civic/identity/signup/verify` | public | 201, 4XX |
| POST | `/civic/identity/sim/link` | member | 201, 4XX |
| GET | `/civic/identity/sim/members` | member | 200, 4XX |
| POST | `/civic/identity/volunteer/enrol` | role:volunteer | 201, 4XX |
| GET | `/civic/identity/volunteer/enrolments` | role:volunteer | 200, 4XX |
| POST | `/civic/identity/volunteer/enrolments/{id}/cancel` | member | 200, 4XX |
| GET | `/civic/identity/volunteer/rechecks` | role:volunteer | 200, 4XX |
| POST | `/civic/identity/volunteer/rechecks/{id}/result` | role:volunteer+scope | 200, 4XX |

## index.ts

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/degraded` | public | 200, 4XX |
| GET | `/civic/ops/jobs` | admin | 200, 4XX |
| GET | `/civic/ops/providers` | admin | 200, 4XX |

## Issues (citizen reports)

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/issues` | public | 200, 4XX |
| POST | `/civic/issues` | member | 201, 4XX |
| GET | `/civic/issues/{id}` | public | 200, 4XX |
| POST | `/civic/issues/{id}/appeal` | member | 201, 4XX |
| POST | `/civic/issues/{id}/confirm` | member | 200, 4XX |
| POST | `/civic/issues/{id}/escalate` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/issues/{id}/me-too` | member | 200, 4XX |
| POST | `/civic/issues/{id}/moderate` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/issues/{id}/rebuttal` | role:officer+scope | 201, 4XX |
| POST | `/civic/issues/{id}/transition` | role:officer+scope | 200, 4XX |
| GET | `/civic/issues/categories` | public | 200, 4XX |
| GET | `/civic/issues/export` | public | 200, 4XX |
| GET | `/civic/issues/feed` | public | 200, 4XX |
| POST | `/civic/issues/media` | member | 201, 4XX |
| GET | `/civic/issues/media/{id}` | member | 200, 4XX |
| GET | `/civic/issues/metrics` | public | 200, 4XX |
| GET | `/civic/issues/mine` | member | 200, 4XX |
| GET | `/civic/issues/mine/{id}` | member | 200, 4XX |
| GET | `/civic/issues/moderation/lexicon` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/issues/moderation/lexicon` | role:moderator\|admin | 201, 4XX |
| POST | `/civic/issues/moderation/lexicon/{id}/review` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/issues/moderation/lexicon/changes` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/issues/moderation/lexicon/changes` | role:moderator\|admin | 201, 4XX |
| POST | `/civic/issues/moderation/lexicon/changes/{id}/review` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/issues/moderation/metrics` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/issues/moderation/queue` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/issues/officer/queue` | role:officer+scope | 200, 4XX |

## media

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| DELETE | `/civic/media/{mediaId}` | member | 204, 403, 404, 409, 4XX |
| GET | `/civic/media/{mediaId}` | member | 200, 404, 4XX |
| GET | `/civic/media/{mediaId}/content` ?variant | public | 200, 302, 403, 404, 4XX |
| GET | `/civic/media/admin/videos/{videoId}/transcode` | admin | 200, 403, 4XX |
| POST | `/civic/media/uploads` | member | 201, 400, 401, 403, 413, 429, 4XX |
| POST | `/civic/media/uploads/{uploadId}/abort` | member | 200, 404, 409, 4XX |
| POST | `/civic/media/uploads/{uploadId}/complete` | member | 200, 202, 400, 404, 409, 422, 4XX, 503 |
| GET | `/civic/media/videos` ?lang | member | 200, 304, 400, 401, 4XX |

## Media hub (news, live, reports)

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/media/admin/numbers` | admin | 200, 4XX |
| GET | `/civic/media/admin/reports` | admin | 200, 400, 4XX |
| POST | `/civic/media/admin/reports/{id}/resolve` | admin+mfa | 200, 4XX |
| GET | `/civic/media/admin/sources` | admin | 200, 400, 4XX |
| POST | `/civic/media/admin/sources` | admin+mfa | 201, 4XX |
| POST | `/civic/media/admin/sources/{id}/check` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/sources/{id}/disable` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/sources/{id}/enable` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/sources/{id}/permission` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/sources/{id}/refresh` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/sources/{id}/stream` | admin+mfa | 200, 4XX |
| POST | `/civic/media/admin/videos` | admin+mfa | 201, 4XX |
| POST | `/civic/media/click` | public | 200, 4XX |
| GET | `/civic/media/live` | public | 200, 4XX |
| GET | `/civic/media/news` ?state&videos | public | 200, 304, 400, 4XX |
| GET | `/civic/media/preview` | public | 200, 4XX |
| POST | `/civic/media/report` | member | 201, 409, 422, 4XX |
| GET | `/civic/media/watch` ?state&limit | public | 200, 400, 4XX |

## Officer onboarding

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/officers/admin/applications/{id}/letter` | admin | 200, 4XX |
| POST | `/civic/officers/admin/applications/{id}/reject` | admin+mfa | 200, 4XX |
| POST | `/civic/officers/admin/applications/{id}/verify` | admin+mfa | 201, 4XX |
| GET | `/civic/officers/admin/queue` | admin | 200, 4XX |
| POST | `/civic/officers/applications` | member | 201, 4XX |
| POST | `/civic/officers/applications/{id}/email/confirm` | member | 200, 4XX |
| POST | `/civic/officers/applications/{id}/email/resend` | member | 200, 4XX |
| POST | `/civic/officers/applications/{id}/withdraw` | member | 200, 4XX |
| GET | `/civic/officers/applications/mine` | member | 200, 4XX |
| GET | `/civic/officers/domains` | public | 200, 4XX |

## ops

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/readyz` | see contract | 200, 503 |

## Phone channels (missed call, IVR, voice note)

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/channels/ivr` | webhook | 200, 4XX |
| POST | `/civic/channels/missed-call` | webhook | 202, 4XX |
| POST | `/civic/channels/voice-note` | webhook | 201, 4XX |

## providers

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| POST | `/civic/channels/sms-receipt` | webhook | 200, 4XX |

## Public data and ops

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/analytics/candidates/{state}` | public | 200, 4XX |
| GET | `/analytics/compare/{state}` | public | 200, 4XX |
| GET | `/analytics/panchayat/{state}` | public | 200, 4XX |
| GET | `/analytics/panchayat/{state}/constituency/{acNo}` | public | 200, 4XX |
| GET | `/analytics/panchayat/{state}/trends` | public | 200, 4XX |
| GET | `/analytics/panchayat/{state}/units` | public | 200, 4XX |
| GET | `/analytics/parties/{state}` | public | 200, 4XX |
| GET | `/byelections` | public | 200, 4XX |
| GET | `/census/{state}/districts` | public | 200, 4XX |
| GET | `/civic/media/admin/library-videos` | admin | 200, 4XX |
| POST | `/civic/media/admin/library-videos` | admin+mfa | 201, 4XX |
| POST | `/civic/media/admin/library-videos/{videoId}/replace` | admin+mfa | 201, 4XX |
| POST | `/civic/media/admin/library-videos/{videoId}/takedown` | admin+mfa | 200, 4XX |
| GET | `/civic/media/admin/usage` | admin | 200, 4XX |
| GET | `/civic/media/admin/videos/{videoId}/captions` | admin | 200, 4XX |
| DELETE | `/civic/media/admin/videos/{videoId}/captions/{lang}` | admin+mfa | 200, 4XX |
| PUT | `/civic/media/admin/videos/{videoId}/captions/{lang}` | admin+mfa | 200, 4XX |
| GET | `/civic/media/blob` | public | 200, 4XX |
| PUT | `/civic/media/blob` | public | 200, 4XX |
| GET | `/civic/media/play/{token}/{videoId}/{label}/{name}` | public | 200, 4XX |
| GET | `/civic/media/play/{token}/{videoId}/{name}` | public | 200, 4XX |
| GET | `/constituencies/{state}/{acNo}` | public | 200, 4XX |
| GET | `/contestants` | public | 200, 4XX |
| GET | `/contestants/{id}` | public | 200, 4XX |
| GET | `/countday/{state}/ac/{acNo}` | public | 200, 4XX |
| GET | `/countday/{state}/index` | public | 200, 4XX |
| GET | `/countday/{state}/latest` | public | 200, 4XX |
| GET | `/countday/{state}/review` | admin | 200, 4XX |
| POST | `/countday/{state}/review/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/countday/{state}/review/{id}/reject` | admin+mfa | 200, 4XX |
| GET | `/countday/{state}/snapshots/{seq}` | public | 200, 4XX |
| GET | `/countday/keys` | public | 200, 4XX |
| GET | `/data-freshness` | public | 200, 4XX |
| GET | `/data-status` | public | 200, 4XX |
| GET | `/data-status/admin` | admin | 200, 4XX |
| GET | `/election-window` | public | 200, 4XX |
| GET | `/elections` | public | 200, 4XX |
| GET | `/elections/{state}/forecast` | public | 200, 4XX |
| GET | `/elections/{state}/marginal` | public | 200, 4XX |
| GET | `/elections/{state}/split-voting` | public | 200, 4XX |
| GET | `/elections/{state}/summary` | public | 200, 4XX |
| GET | `/elections/{state}/swing` | public | 200, 4XX |
| GET | `/elections/{state}/turnout` | public | 200, 4XX |
| GET | `/electors/{state}` | public | 200, 4XX |
| GET | `/geo/{state}/{file}.geojson` | public | 200, 4XX |
| GET | `/geo/{state}/places.json` | public | 200, 4XX |
| GET | `/geo/{state}/places/{level}/{code}` | public | 200, 4XX |
| GET | `/geo/{state}/polling-stations` | public | 200, 4XX |
| GET | `/geo/{state}/search` | public | 200, 4XX |
| GET | `/geo/{state}/units` | public | 200, 4XX |
| GET | `/geo/{state}/village-labels.json` | public | 200, 4XX |
| GET | `/geo/{state}/village-points` | public | 200, 4XX |
| GET | `/geo/{state}/village-polygons` | public | 200, 4XX |
| GET | `/health` | public | 200, 4XX |
| GET | `/history/{state}` | public | 200, 4XX |
| GET | `/history/constituency/{state}/{acNo}` | public | 200, 4XX |
| GET | `/history/datasets` | public | 200, 4XX |
| GET | `/history/elections` | public | 200, 4XX |
| GET | `/history/office-holders` | public | 200, 4XX |
| GET | `/history/party/{id}/seats-over-time` | public | 200, 4XX |
| GET | `/history/revisions` | public | 200, 4XX |
| GET | `/members/{state}` | public | 200, 4XX |
| GET | `/members/{state}/{type}/{acNo}` | public | 200, 4XX |
| GET | `/office-holders` | public | 200, 4XX |
| GET | `/parties` | public | 200, 4XX |
| GET | `/parties/{code}` | public | 200, 4XX |
| GET | `/party-switches` | public | 200, 4XX |
| GET | `/people/admin/requests` | admin | 200, 4XX |
| POST | `/people/admin/requests/{id}/resolve` | admin+mfa | 200, 4XX |
| POST | `/people/admin/takedowns` | admin+mfa | 200, 4XX |
| POST | `/people/requests` | public | 201, 4XX |
| GET | `/people/status` | public | 200, 4XX |
| GET | `/photos/{file}` | public | 200, 4XX |
| GET | `/photos/admin/submissions` | admin | 200, 4XX |
| POST | `/photos/admin/submissions/{id}/decide` | admin+mfa | 200, 4XX |
| GET | `/photos/admin/submissions/{id}/file` | admin | 200, 4XX |
| GET | `/photos/index.json` | public | 200, 4XX |
| GET | `/photos/leaders.json` | public | 200, 4XX |
| POST | `/photos/submissions` | public | 201, 4XX |
| GET | `/states` | public | 200, 4XX |

## Pulse surveys

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/survey-admin/responses` | admin | 200, 4XX |
| GET | `/civic/surveys` | public | 200, 4XX |
| POST | `/civic/surveys` | role:politician\|officer\|journalist\|admin | 201, 4XX |
| GET | `/civic/surveys/{id}` | public | 200, 4XX |
| PATCH | `/civic/surveys/{id}` | member | 200, 4XX |
| POST | `/civic/surveys/{id}/cancel` | member | 200, 4XX |
| POST | `/civic/surveys/{id}/close` | member | 200, 4XX |
| GET | `/civic/surveys/{id}/credential/eligibility` | member | 200, 4XX |
| GET | `/civic/surveys/{id}/credential/key` | public | 200, 4XX |
| POST | `/civic/surveys/{id}/credential/request` | member | 200, 4XX |
| POST | `/civic/surveys/{id}/open` | member | 200, 4XX |
| POST | `/civic/surveys/{id}/panel/review` | role:admin\|survey_panel | 200, 4XX |
| POST | `/civic/surveys/{id}/respond` | public | 201, 4XX |
| GET | `/civic/surveys/{id}/results` | public | 200, 4XX |
| GET | `/civic/surveys/{id}/results/method` | public | 200, 4XX |
| POST | `/civic/surveys/{id}/submit` | member | 200, 4XX |
| GET | `/civic/surveys/{id}/versions/{n}` | public | 200, 4XX |
| GET | `/civic/surveys/mine` | role:politician\|officer\|journalist\|admin | 200, 4XX |
| GET | `/civic/surveys/quota` | role:politician\|officer\|journalist\|admin | 200, 4XX |
| GET | `/civic/surveys/registry/log` | public | 200, 4XX |

## Representatives

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/representatives/issues/{id}/grievance` | role:politician+scope | 200, 4XX |
| POST | `/civic/representatives/issues/{id}/grievance` | role:politician+scope | 201, 4XX |
| POST | `/civic/representatives/issues/{id}/reply` | role:politician+scope | 201, 4XX |
| GET | `/civic/representatives/issues/{id}/reply/mine` | member | 200, 4XX |
| POST | `/civic/representatives/issues/{id}/reply/revise` | role:politician+scope | 201, 4XX |
| GET | `/civic/representatives/moderation/queue` | role:moderator\|admin | 200, 4XX |
| POST | `/civic/representatives/replies/{id}/review` | role:moderator\|admin | 200, 4XX |
| GET | `/civic/representatives/schemes` | public | 200, 4XX |

## Role dashboards

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/scope/audit/summary` | role:eci_liaison\|admin | 200, 4XX |
| GET | `/civic/scope/export` | role:journalist | 200, 4XX |
| GET | `/civic/scope/issues/summary` | role:politician\|officer\|journalist\|admin+scope | 200, 4XX |
| GET | `/civic/scope/me` | member | 200, 4XX |
| GET | `/civic/scope/surveys/summary` | role:politician\|officer\|journalist\|eci_liaison\|admin+scope | 200, 4XX |
| GET | `/civic/scope/units` | role:politician\|officer\|journalist\|admin+scope | 200, 4XX |

## vault

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| DELETE | `/civic/vault` | member | 200, 4XX |
| GET | `/civic/vault` | member | 200, 4XX |
| DELETE | `/civic/vault/docs/{kind}` | member | 200, 4XX |
| GET | `/civic/vault/docs/{kind}` | member | 200, 4XX |
| PUT | `/civic/vault/docs/{kind}` | member | 200, 4XX |
| PUT | `/civic/vault/key` | member | 200, 4XX |

## Video broadcasts

| Method | Path and query | Auth | Answers |
|---|---|---|---|
| GET | `/civic/videocast` | member | 200, 4XX |
| POST | `/civic/videocast/{id}/view` | member | 200, 4XX |
| GET | `/civic/videocast/admin` | admin | 200, 4XX |
| POST | `/civic/videocast/admin` | admin+mfa | 201, 4XX |
| POST | `/civic/videocast/admin/{id}/approve` | admin+mfa | 200, 4XX |
| POST | `/civic/videocast/admin/{id}/recall` | admin+mfa | 200, 4XX |
| POST | `/civic/videocast/admin/{id}/reject` | admin+mfa | 200, 4XX |
| GET | `/civic/videocast/admin/windows` | admin | 200, 4XX |
| POST | `/civic/videocast/admin/windows` | admin+mfa | 201, 4XX |
| POST | `/civic/videocast/admin/windows/{id}/end` | admin+mfa | 200, 4XX |
