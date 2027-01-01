# API design

Design only. The baseline is the 347 routes in [ROUTE_INVENTORY.md](ROUTE_INVENTORY.md); this document says which rules apply to them, how the screens use them, and what must be added.

## 1. Principles
1. **Stable first.** The front end is built on today's routes. Existing paths, methods and response fields do not change in `/api/v1`. A breaking change means `/api/v2` for that route group only, with `v1` kept for an announced period.
2. **Additive changes only inside a version:** new optional fields, new routes, new query parameters.
3. **Privacy rules are part of the contract.** A route that returns counts hides small ones (the existing minimum cell rules); a route that returns a person-linked record needs the caller to be that person or hold a scoped role; no route returns another person's identifier. The contract test checks the documented response shape, and the privacy tests stay as they are.
4. **One error shape**, one auth scheme, one way to page, one way to retry. See section 3.

## 2. Surfaces
| Surface | Mount | Audience | Auth |
|---|---|---|---|
| Public data | `/api/v1/...` (elections, constituencies, geo, people, history, analytics, count day) | anyone, including the lite page | none; cached |
| Civic | `/api/v1/civic/...` | signed-in members, volunteers, officers, admins | bearer session token, roles |
| Operations | `/healthz`, `/readyz`, `/metrics`, `/api/v1/degraded` | load balancer, monitoring | network-restricted |
| Webhooks | `/api/v1/civic/channels/sms-receipt` and any added provider callbacks | providers | HMAC signature, no session |
| Dev only | `/api/v1/civic/demo`, `/api/v1/civic/e2e` | developers, tests | refused in production |

## 3. Conventions (target; existing routes are brought in line when touched, story S-265)
**Versioning.** Path prefix `/api/v1`. Response header `X-API-Version`. Deprecations carry `Deprecation` and `Sunset` headers.

**Authentication.** `Authorization: Bearer <session token>`; tokens are opaque, server-side sessions (existing). Some admin actions additionally need a fresh second factor (labelled `admin+mfa` below); others today need the admin role only. No credentials in query strings.

**Authorisation.** Every route declares one of `public`, `member`, `role:<name>[+scope]`, `admin`, `admin+mfa`, `webhook`. The declaration is data (a table in code, exported into the contract), and a test fails if a mounted route has none (S-263).

The table is `server/authz/table.ts`; it records what each route does and enforces nothing itself. `tests/authz/` walks the running application (not the source), fails on a route without a label or a label without a route, and probes the refusals over HTTP: no session, a person with no role, a person holding every other role, an admin without a second factor, an unsigned webhook. Outside production the server also logs unlabelled routes at start-up. A new route needs a line in the table.

What the table shows as it stands today, recorded for a decision and deliberately not changed by S-263:
- A second factor is asked for role changes, break-glass requests, officer verify and reject, notification admin writes and the assisted-participation switch (a new code every time), and for media sources and videos, video broadcasts, broadcast polls, people requests and takedowns, photo decisions and count-day approvals (one code covers the sign-in for 15 minutes, S-277). Hamlet review and survey administration still need the role only.
- The telephone webhooks accept unsigned calls outside production when neither a signing secret nor an address list is configured.
- A few role routes validate input or look the item up before the role check, so a signed-in person without the role can get 400 or 404 instead of 403.

**Errors.** One JSON shape, already used by most routes:
```json
{ "error": "same_person", "code": "same_person", "message": "a different admin must switch a source on", "request_id": "..." }
```
HTTP status: 400 invalid input, 401 not signed in, 403 not allowed, 404 not found (also used to hide existence), 409 conflict or rule violation, 413 too large, 422 only when input is well-formed but semantically refused, 429 rate limited with `Retry-After`, 5xx server. `request_id` matches the log line.

**Paging.** Lists that can grow use cursors, not offsets: `GET /x?limit=50&cursor=<opaque>` returns `{ items, next_cursor }` (`next_cursor` is `null` at the end). `limit` default 50, maximum 200. Order is fixed and documented per route. Small fixed lists (categories, parties) stay unpaged.

**Idempotency.** Writes a client may retry (report an issue, "me too", submit a survey answer, report a media item, finish an upload) accept `Idempotency-Key` (a UUID, kept 24 hours). The same key and body returns the first result; a different body with the same key is 422. Existing one-per-person rules (for example one report per person per item) stay and remain the real guard.

**What of these three is built (S-265).** The helpers are `server/http/errors.ts`, `paging.ts` and `idempotency.ts`. They are used by the media hub, the issue routes, the admin routes and the media store routes (below).
- Errors: refusals and failures of the media hub, the issue routes (`/civic/issues`), the admin routes (`/civic/admin`) and the media store routes carry `error`, `code`, `message` and `request_id`. The text that was in `error` stays there, and fields a route already sent stay; a route's own `code` is kept, else the code is one per status (`bad_request`, `not_found`, `conflict`, ...). A sign-in or role refusal still comes from the shared guards in their older shape, and the other modules (surveys, consultations, channels, scope, notify, people) are unchanged.
- Paging: `GET /civic/media/admin/sources` (newest first) and `/admin/reports` (open first, then newest) page when asked with `limit` or `cursor`. They keep their own field names (`sources`, `reports`) and add `next_cursor`; without either parameter the answer is as before, including the cap of 100 reports. A report resolved while someone is paging moves to the resolved part of the list. `GET /civic/admin/role-requests` (also `/roles/requests`) pages the same way, newest first (ties by id), field `requests`; without `limit` or `cursor` it is the newest 200 as before. `GET /civic/audit/entries` (the public, redacted chain) always adds `next_cursor`; `cursor` continues from it (then `limit` is 1 to 200); without `cursor` the older `from`, `limit` (to 500) and `next_from` answer exactly as before.
- Idempotency, also on `POST /civic/issues` (report), `POST /civic/issues/:id/me-too` and `POST /civic/media/uploads/:id/complete` (needs `MEDIA_UPLOADS_ENABLED=1`): a repeat with the same key gets the first answer (a me-too retried after a lost answer is told it was counted, not "not counted again"; a completion retried after a lost answer is 200 with the same `media_id`, not 409 `already_completed`). An answer that is a 4xx is saved too, so a client that was refused because the file had not yet arrived (`not_uploaded`) must use a new key for its next try. Not on survey, broadcast or panel answers (above).
- How it works, shown on `POST /civic/media/report`: a repeat with the same key and body gets the saved answer with `Idempotency-Replayed: true`; another body is 422 `idempotency_key_reused`; a repeat while the first still runs is 409 `idempotency_in_progress`. JSON answers of 2xx and settled 4xx are saved for 24 hours, encrypted, under a keyed hash of person, method, path and key, in a database of its own (`CIVIC_IDEMPOTENCY_DB`). The record is not written in one transaction with the route's own write, so the route's own duplicate rule stays the real guard.
- Anonymous survey and broadcast answers must not get this middleware: a person-scoped record would tie a person to an answer that is built to have no person. A retry there needs a design tied to the anonymous credential.
- A browser on a listed origin (`CORS_ORIGINS`) may send the header.

**Public media API v2, what is built (S-270, first part).** The v1 routes answer as before.
- `GET /civic/media/videos` (signed in, like the v1 video list): the Watch library only, newest first, 50 a page by default and 200 at most. Every item is `kind: "link"`; `renditions` is empty and `poster_url`, `manifest_url`, `duration_ms` are null until we host and process video (S-258, S-260).
- `GET /civic/media/news` with `limit` or `cursor`: every kept item in time order, with `next_cursor`.
- `GET /civic/media/news?videos=0` (S-293): headlines only, one per link and title, at most 10 of a source; each item carries `lang`, as do the channels of `GET /civic/media/live`.
- `GET /civic/media/watch?state&limit` (S-293, public): the videos of the last 12 hours, newest first; older video rows are deleted (S-292).
- Both carry a strong `ETag` over the bytes sent and answer 304 to a matching `If-None-Match`, with `Cache-Control: no-store`. A browser on a listed origin may send `If-None-Match` and read `ETag`.

**Caching** (S-268, checked by `tests/contract/caching.test.ts`).
- Every public read says who may keep it; one that may be kept carries an `ETag` over its data, so it changes when the data changes, and answers a matching `If-None-Match` (also in a list, or weak) and `HEAD`. `GET /data-freshness` carries the time of the answer, so its tag is weak and covers everything but that time. One exception: consultation clause audio matches only its exact tag.
- `immutable` is used only for count-day snapshots, whose address names the version.
- A civic read that says nothing about caching is `no-store`. The civic reads another party may keep are the published ones listed in that test (consultations, surveys, public issues, schemes, officer domains). Two signed-in reads are not `no-store`: an issue photo (`private, max-age=3600`) and the journalist export, which answers with the same bytes and headers as the public export (`public, max-age=300`).
- Read performance (second part): five indexes on the issues store for the reads that scanned a table at 200,000 issues, with before and after numbers (SQLite, one laptop), and an optional read-only database for the public issue list and feed: `docs/backend/READ_PERFORMANCE.md`. No read replica exists; no MySQL plan was measured.

**Rate limits.** Per-IP and per-session buckets, returned in `RateLimit-*` headers; stricter on sign-in, codes and uploads (existing limits are kept; story S-264 moves the counters to a shared store).

**Time and ids.** Times are ISO 8601 UTC with `Z`. Ids are opaque strings (UUID today); clients never parse them.

**Language.** `Accept-Language: te|en` or `?lang=`; text fields come with `_en` and `_te` pairs as today.

**Files.** Never sent through JSON. Uploads use the two-step flow in section 6; downloads are by CDN URL (public) or by an authorised API stream (private).

## 3a. The contract and its checks (S-247)
- The contract is two files read as one: `openapi.routes.yaml` (generated by `npm run backend:contract`: every route in the code, its `x-auth` label and recorded shapes) and `openapi.yaml` (hand written: shared rules and media operations; `x-status: planned` marks what is designed and not built). `npx tsx scripts/route-inventory-contract.ts out.json` writes the merged document.
- `tests/contract/contract.test.ts` resolves every `$ref` and compares the merged contract with the routes of the running application, both ways.
- Shapes live in `contract-shapes.json`. They are recorded from real requests on invented test data (`tests/contract/scenarios.ts`): `RECORD_SHAPES=1 npx vitest run tests/contract/shapes.test.ts`, then `npm run backend:contract`. A normal run repeats the requests and fails when an answer no longer fits. A shape says what was seen: an array that was always empty has no item shape, and a field present in every sample is listed as required.
- Writes get their shapes from the journeys in `tests/contract/journeys.ts`. Where a write needs an outside party, the journey uses a stand-in in the test process (the development SMS and mail outboxes, a software security key, a key capability and a receipt gateway that answer fixed values, a count-day review item written to a temporary folder): such a shape is the shape of our answer and does not show that a provider works.
- Not covered by a shape: refusals and errors (only the successful answers the scenarios got are recorded), other variants of an answer than the one the journey took, and anything under "part never observed" below.

Shapes recorded: 394 of 400 operations (108 of 108 public reads); 156 of them have a part never observed.
The 11 media storage routes of `server/media` (S-258, S-261, S-269) are recorded by `mediaStoreJourney` in `tests/contract/journeys.ts`, which runs with `MEDIA_UPLOADS_ENABLED=1` and uploads invented files: a member photo (read and deleted), a public poster (read by its signed link and by the content route), and two library videos (registered, state read, replaced, taken down). Its stand-ins: the local-folder object store (not an S3-compatible one) and the heuristic scanner (not a virus scanner); the files are a few invented bytes with the right magic numbers, and the run removes them. The `DELETE` answer has no body and is recorded as such.

## 4. Screen to API map (current UI)
| Screen or tab | What it shows | Main routes (see the inventory for the full list) | Notes for the backend |
|---|---|---|---|
| Home, Elections, Analytics | results, summaries, swing, marginal seats, forecast, turnout, compare, parties | `GET /elections`, `/elections/:state/summary`, `/swing`, `/marginal`, `/forecast`, `/turnout`, `/analytics/*`, `/history/*` | pure reads; cache hard; data version in the ETag |
| Map | constituency, district, mandal boundaries, village points, polling stations | `GET /geo/:state/*.geojson`, `/geo/:state/search`, `/village-points`, `/polling-stations`, basemap | large static files: CDN, `immutable`, gzip or brotli |
| Constituencies | profile, members, contestants, party history | `GET /constituencies/:state/:acNo`, `/members/*`, `/contestants`, `/history/constituency/*` | reads |
| People and parties | parties, office holders, takedown and correction requests | `GET /parties`, `/office-holders`, `POST /people/requests` | request routes are rate limited and audited |
| Civic: sign up and sign in | phone or email code, PIN, sessions, residence, households, volunteer enrolment | `/civic/identity/*`, `/civic/households/*` | identity store; strict limits; no enumeration |
| Civic: report an issue, my reports | feed, categories, create, me too, confirm, appeal, media upload | `/civic/issues/*`, `POST /civic/issues/media` | issues store only holds pseudonyms; media goes to object storage (S-258) |
| Civic: surveys | registry, credential, respond, results | `/civic/surveys/*`, `/civic/broadcast/*` | survey store; no person id with an answer |
| Civic: consultations | list, read, comment, results | `/civic/consultations/*` | content; audio files in object storage |
| Civic: officer and representative screens | applications, replies, moderation | `/civic/officers/*`, `/civic/representatives/*`, `/civic/issues/moderation/*` | role scoped |
| Civic: admin consoles | publish a survey, send a notification, approve a video, media sources and reports, audit, break-glass | `/civic/broadcast/*`, `/civic/notify/*`, `/civic/videocast/admin/*`, `/civic/media/admin/*`, `/civic/admin/*` | two-person rules and MFA; every action audited |
| Media: News | headlines from approved sources | `GET /civic/media/news` | v2 pages by cursor and carries an ETag (S-270) |
| Media: Watch | own videos, YouTube news videos, library | `GET /civic/videocast`, `GET /civic/media/watch` | v2 adds `GET /media/videos` with renditions (S-270) |
| Media: Live | channels, health | `GET /civic/media/live` | unchanged |
| Media: From us | approved broadcast videos, corrections | `GET /civic/videocast` | unchanged |
| Pulse surveys | published figures, method | `/civic/surveys/*/results` | counts hidden under the minimum |
| Methodology, FAQ, Privacy, Terms | static text | `GET /data-status`, `/data-freshness` | |

## 5. Gaps found by walking the UI (new or changed work)
| # | Gap | Change | Story |
|---|---|---|---|
| 1 | Videos can only be a link to a file on an approved host | add upload and transcoding (see MEDIA_STORAGE.md) with `POST /media/uploads`, `POST /media/uploads/:id/complete` | S-258, S-260, S-269 |
| 2 | Citizen photos and consultation audio are files on one disk | store in object storage with a metadata row | S-258, S-259 |
| 3 | News and video lists return everything | cursor paging and `ETag` | S-270 |
| 4 | No published API contract | OpenAPI from the inventory, contract tests | S-247 |
| 5 | Mixed error and paging styles in older routes | bring in line when a route is touched | S-265 |
| 6 | Rate limit and session state live in one SQLite file | shared store | S-264 |
| 7 | Background work (feed reading, retention purge, notification sending) assumes one process | locks and an outbox for several servers | S-266 |
| 8 | Public JSON is served by the app | CDN in front, versioned URLs | S-268, S-261 |
| 9 | No `/readyz` that checks the database and the object store | add checks | S-267 |
| 10 | Admin lists (reports, audit entries, sources) are unpaged | cursor paging (media reports and sources, role requests, audit entries: built) | S-265 |

## 6. New endpoints for media (summary; full shapes in `openapi.yaml`)
Uploads are two steps so large files never pass through the app server:

1. `POST /api/v1/civic/media/uploads` with `{ purpose, filename, content_type, size_bytes, sha256 }` returns `{ upload_id, method, url, headers, expires_at }` (a short-lived presigned URL; multipart for large files returns part URLs).
2. The client sends the file straight to object storage.
3. `POST /api/v1/civic/media/uploads/:id/complete` verifies size and hash, queues the scan and processing, and returns `{ media_id, state: "processing" }`.
4. `GET /api/v1/civic/media/:id` returns `{ state, variants, poster, duration }`; the client polls or the admin screen refreshes.

`purpose` is one of `issue_photo`, `consultation_audio`, `video`, `video_poster`, `source_logo`. Each purpose has its own size cap, allowed types, who may upload, scanning and retention (a table in MEDIA_STORAGE.md). A citizen photo is not readable by anyone until the scan passes and the person's own re-encoded copy is stored.

Reading: public media (library videos, posters, public photos) by CDN URL; private media (citizen photos, audio) by `GET /civic/media/:id/content`, which checks who is asking, then streams (or redirects to a very short-lived signed URL when the object is not application-encrypted).

## 7. Compatibility of existing routes with the move
No existing route changes shape because of MySQL. The things that can change are performance and a few edge behaviours, all listed with their fixes in DATA_MODEL_MYSQL.md section 3 and proven by the same test suite running on both engines (S-248, S-271).
