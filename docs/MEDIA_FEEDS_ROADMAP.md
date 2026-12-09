# Media feeds roadmap: News, Watch, Live (stories S-288 to S-300)

Written 2026-12-08 against `dev` at `3bab6ff`. Background: [MEDIA_HUB.md](MEDIA_HUB.md), [MEDIA_SOURCES_RESEARCH.md](MEDIA_SOURCES_RESEARCH.md).

## Owner decision (2026-12-08)
The staging site teluguvoter.com (`NODE_ENV=staging`) shows all loaded candidate sources in preview mode (`CIVIC_PREVIEW_SOURCES=1`) with a banner saying they have not given permission. Production rules do not change: the setting is ignored in production, and no permission record is invented.

## What was measured
A built bundle was run locally on port 3300 with staging-like settings and a throw-away database, reading the real public feeds, on Windows with Node 26 (the container runs Node 24). These are one run from one network; the dev server may see different answers from publishers.

### Why the site is empty
Every source is switched off with no permission record, and the staging compose file does not set `CIVIC_PREVIEW_SOURCES`.

### With preview on
| Measure | Result |
|---|---|
| Server up | 1.1 s; no feed is read until somebody opens the News tab |
| First `/media/news` answer | 0 items, all 90 news sources "stale" |
| After 2 s / 30 s / about 60 to 90 s | 150 / 345 / 511 items (126 to 150 headlines, about 385 videos) |
| `/media/live` | 29 channels in 18 ms, no health state |
| Answer size | 235 KB per `/media/news`; the Watch tab downloads the same answer again |
| Outbound requests in 68 s | **921** for about 90 feeds, 141 MB downloaded |
| Memory | 116 MB at start, **peak 365 MB**, 343 MB at the end. The container limit is 384 MB |
| Feeds never read | 5: Oneindia Telugu (403), Andhra Prabha and All India Radio (8 s timeout), Andhra Jyothy (6 MB) and Telangana Today (1.8 MB) over the size limit |
| Feeds that failed some of the time | Vaartha (429, caused by our repeated requests), telangana.gov.in, Vaartha (timeouts) |
| Rows after one pass | 2248, with 113 `/shorts/` videos |

### Defects behind those numbers
1. **Refresh stampede.** Every `/media/news` request starts its own refresh loop. Several visitors read every feed several times at once. This is the memory peak and the 429 answers.
2. **No schedule.** News is read only when somebody asks.
3. **The size limit is checked after the whole body is in memory**, and counts characters, not bytes.
4. **No protection against server-side request forgery.** Redirects are followed anywhere (97 redirects in the run) and private addresses are not refused.
5. **Undated items are stamped "now".** The PIB feed has no dates and is in Hindi, so all five "Top today" tiles and the first swipe story were Hindi.
6. **Shorts count as headlines**, because videos are told apart by the `/watch` address.
7. **Videos are kept for 7 days.** The 12 hour Watch window exists only in the browser.
8. Each public read runs a database write (`applyPreviewSources`).

### What a signed-out visitor sees (phone 375 px and desktop 1366 px)
- **News:** works after the first minute. On a phone the first headline starts at 686 of 812 px, under the banner, tabs, notes and a list of failing outlets. Headlines and videos are mixed.
- **Watch:** works. The latest video starts. 295 rows are drawn at once.
- **Live:** the default (ABN, a pasted video link) plays. **18 of 29 channels answered YouTube error 150** (not playable in an embed), 1 never started (DD Saptagiri), 10 played: ABN, V6, Akashvani, Al Jazeera, DD News, DW, Euronews, FRANCE 24, NHK World, TRT World. TV9, NTV, Sakshi, 10TV, TV5 and ETV failed. The page cannot tell and shows YouTube's error inside the player. YouTube does send the error to the page, so we can show our own state. The result may differ on the real domain.
- No address opens the Media tab; a reload goes to Home.

## Decisions made in this plan (reversible)
- The News tab shows headlines only. YouTube videos are in the Watch tab. The old `/media/news` answer still includes videos for other clients.
- The Watch window stays 12 hours (owner's choice of 2026-12-02) and is now enforced by the server: older video rows are deleted. An admin's pasted video therefore lasts 12 hours, not 7 days.
- "Videos do not persist" covers outside news videos and streams: we keep title, link, outlet and time only. Our own admin-approved broadcast videos are not part of this. Encrypted database backups can still hold a deleted title and link until they expire.
- No new packages. No HLS player.

## Stories and acceptance criteria
| Id | Story | Acceptance criteria | Lane |
|---|---|---|---|
| S-288 | Scheduled refresh | A job reads due feeds at start and every 5 minutes (each feed at most every 15). One refresh runs at a time, at most 4 feeds at once. Visitors never start a second one. A failing feed backs off up to 6 hours. | dev2 |
| S-289 | Safe feed fetching | https only; private, loopback and link-local addresses refused at connect time and on every redirect (at most 3); 8 s total; reading stops at 2 MB after decompression; audio and video content types refused unread. | dev1 |
| S-290 | Robust feed parser | Items without a real date are dropped; a cut-off feed still gives its complete items; parsing time grows linearly; Shorts are recognised. | dev1 |
| S-291 | Database changes | `mhub_news.is_video`; `mhub_sources.lang`, `etag`, `last_modified`, `fail_count`, `next_fetch_at`; existing rows filled in; MySQL baseline regenerated; repository tests pass on both engines. | dev2 |
| S-292 | Videos do not persist | Video rows older than 12 hours are deleted by the job and never inserted again; headlines older than 7 days are deleted even if every fetch fails. | dev2 |
| S-293 | Watch and News APIs | New public `GET /media/watch`; `/media/news?videos=0`; items and channels carry `lang`; duplicates removed; no outlet fills the list; "Top today" takes one story per outlet, Telugu first. Authorisation table, OpenAPI and contract updated. | dev2 |
| S-294 | News tab | Headlines only, language choice, first headline visible without scrolling on a phone, short stale note, banner wording fit for a public test site, clear loading and empty states, signed out. | dev3 |
| S-295 | Watch tab | Uses `/media/watch`; 30 rows at a time; retries while the first read is running; signed out. | dev3 |
| S-296 | Media addresses | `#/media`, `#/media/watch`, `#/media/live` open the right tab and survive a reload. | dev3 |
| S-297 | Live tab | Telugu channels first; a channel YouTube refuses shows "unavailable" with a link and a next button; the automatic start moves to the next working channel; usable on a phone. | dev4 |
| S-298 | Staging preview switch-on | Staging compose sets preview mode and a heap limit; a smoke script checks a deployed server; documents updated. Deploy itself is done after the merge. | dev5 |
| S-299 | Tests that enforce the rules | Guard tests: nothing in the media hub writes files, stores media bytes or proxies a stream; browser tests for the three tabs, signed out, phone and desktop. | dev5 |
| S-300 | Feed health for admins | Media admin shows last success, last error, failure count and next try. | dev4 |

## Lanes and shared files
| Lane | Owns |
|---|---|
| dev1 Safe fetch and parser | `server/civic/mediahub/safeFetch.ts`, `feedParser.ts`, `.env.example` |
| dev2 Server, database, API | `server/civic/mediahub/index.ts`, `server/civic/jobs.ts`, `server/data/**`, `server/authz/table.ts`, `docs/backend/**`, `tests/contract/**`, existing media hub unit tests |
| dev3 News and Watch front end | `MediaPage`, `NewsList`, `WatchPlayer`, `playerLogic`, `mediaText`, `src/api/mediahub.ts`, `src/App.tsx` |
| dev4 Live and admin front end | `LiveList`, new `liveLogic`, `liveText`, `MediaAdmin` |
| dev5 End to end, staging, documents | `e2e/media*`, `e2e/server-env.ts`, `deploy/docker-compose.staging.yml`, `docs/MEDIA_HUB.md`, `docs/DEPLOY_IONOS.md`, `scripts/media-smoke.mjs` |

## Order
1. Merge dev1, then dev2 (dev2 uses dev1's modules).
2. Merge dev3, then dev4.
3. Merge dev5 and run its browser tests against the merged code.
4. Run lint, ESLint, docs check, unit tests, MySQL repository tests, build and browser tests. Update the tracker and scenario list.
5. Repeat the live measurement locally with preview on. Target: peak memory under 250 MB, each feed read once per cycle.
6. Push `dev`, deploy to the dev server, run the smoke script, and check Live by hand on a real phone.

## Risks
- **Live may stay mostly unavailable for Telugu channels.** YouTube decides what can be embedded. We show it honestly; we cannot fix it.
- Publishers may block the server's address (403 or 429) more often than a home connection.
- Memory: the 384 MB limit is shared with the whole app. The stampede fix is the main protection.
- Showing outlets without permission on a public site carries legal risk even with a banner. Switching preview off hides them at once.
- A rebuilt feed fetcher can behave differently from `fetch` (compression, redirects). The dev-server smoke check covers this.
- All new Telugu text is machine-drafted and not reviewed.

## What stays with the owner
- Written permission from outlets and channels before anything real goes to production.
- A YouTube Data API key, if the app should find each channel's current live video by itself. Without it, an admin pastes the link, and admins cannot sign in on staging while sign-up codes are not delivered.
- Counsel on automatic playback, YouTube thumbnails and embedding.
- Whether the public staging site should be hidden from search engines while preview is on.
- A native speaker's review of the Telugu text.
