# Developer 2: media on the server

Branch `claude/wave9-dev2`. Rules: `docs/roadmap/assignments/README.md`. Decisions that bind you: L3 (the video proof stays open), L17, wave 8 D2, D3, D5. Test ids: E2E-522 to 551. Dev server port 3102.

## Files you alone edit
`server/media/**`, `server/civic/media/**`, `scripts/media-*.ts`, `tests/civic/media.*.test.ts`, `tests/media/**`, `docs/backend/MEDIA_STORAGE.md`, `e2e/media-upload.spec.ts`, `e2e/media-migrate.spec.ts`, `e2e/media-cost-report.spec.ts` (only if an admin screen exists), `e2e/video-pipeline.spec.ts`. New fixtures under `e2e/fixtures/media/**` and `tests/media/fixtures/**` (small, invented, no real person). Not yours: `package.json`, `.env.example`, `server/authz/table.ts`, OpenAPI and response-shape files (send the lead the lines).

## No downloads
ffmpeg, ClamAV and an image library are NOT approved. Do not add them, do not run a pull. Real-encoder and real-scanner tests say "skipped" when `FFMPEG_PATH` or a scanner address is absent. Use the MinIO and nginx images already on this machine, with your own container names and ports, and stop only what you started.

## Phase 1, in this order

### 1. S-303 (new child story of S-260): range requests read only the bytes asked for
Build: in `server/media/router.ts` and `server/media/videoServe.ts` (and the stores they read), a `Range` request reads only the requested bytes from the local store and from the S3 store; today each range request loads the whole file into memory (wave 8 D3). A bad or unsatisfiable range answers 416. `MEDIA_VIDEO_SERVING` stays off by default.
Acceptance: both stores serve ranges without loading the file; a large-file test shows memory stays flat; 416 on a bad range; a plain request without `Range` is unchanged.
Tests (ids already on S-303): `@E2E-522` local store range; `@E2E-523` S3 store range (MinIO; skipped when absent); `@E2E-524` a large invented file (for example 200 MB sparse) served in ranges with heap growth under a stated bound; `@E2E-525` 416 and no-Range behaviour.

### 2. S-306 (new child story of S-258): uploads in parts and a scan queue
Build: first read what `server/media/s3Store.ts` already does. (a) Uploads in parts for large files in the S3 adapter, with cleanup of an aborted upload. (b) Scanning moves to a queue with states (pending, clean, infected, failed), retries with a limit, fail-closed (a file that could not be scanned stays hidden), so the upload request does not wait for the scan. The scanner stays the existing simulator (`server/media/scan.ts`, `clamd.ts`); no real scanner.
Acceptance: as above, tests pass against the local MinIO, and a failed or unreachable scan never shows the file.
Tests (ids on S-306): `@E2E-526` multipart upload; `@E2E-527` aborted upload cleaned up; `@E2E-528` queue states; `@E2E-529` retry then fail-closed; `@E2E-530` upload request returns before the scan finishes; `@E2E-531` browser test `e2e/media-upload.spec.ts`.
Parent S-258 extra ids: `@E2E-536` to `@E2E-539` (media routes recorded in the response shapes: send the lead the lines; the MinIO run). Parent stays blocked: a real bucket, a real scanner, an image library.
Video (QA 2): a resident uploads a photo; it is hidden while the scan is pending and shown once it passes; a file carrying the simulator's "infected" marker and a file over the size cap are each refused with a plain message.

### 3. S-260 (parent, stays blocked): ffmpeg test and approval flow
Build: a test that runs the existing ffmpeg arguments against a real ffmpeg when `FFMPEG_PATH` is set and says "skipped" otherwise; the browser test of the two-person approval with the stand-in transcoder.
Tests: `@E2E-544` ffmpeg arguments (skipped without `FFMPEG_PATH`); `@E2E-545` `e2e/video-pipeline.spec.ts`; `@E2E-546` serving is off by default; `@E2E-547` spare.
Video: an admin uploads a clip with captions; the same admin cannot approve it; a second admin reads the captions and approves; the clip appears in the residents' list. Stand-in transcoder, so no real encode or playback is shown; say so on the first screen of the test with a log line.

## Phase 2 (starts when the lead says), in this order

### 4. S-259 (parent): move existing files
Build: a test that an interrupted move resumes and ends with the right counts and checksums; a timed rehearsal of several thousand invented files against the local MinIO (report headed SYNTHETIC); an operator run sheet for the production run and rollback window (the length of the window is blank: the owner decides).
Tests: `@E2E-540` resume; `@E2E-541` counts and checksums; `@E2E-542` rehearsal report; `@E2E-543` `e2e/media-migrate.spec.ts` (a profile photo and an issue photo are shown, the files are moved to the stand-in store, the same pages show the same photos).

### 5. S-257 (parent): bucket rules in Google Cloud Storage form
Build: `scripts/media-bucket.ts` and `server/media/bucketRules.ts` also write lifecycle rules in the GCS form (versioning on, old versions expire after 7 days, wave 8 D5), plus quarantine-area rules (bucket-side encryption, short lifetime), and a provisioning checklist with every command in order and what each changes. Mark the GCS rules "written from general knowledge; not proven until run on a real bucket". No account, no command is run against a cloud.
Tests: `@E2E-532`, `@E2E-533`, `@E2E-534`, `@E2E-535` on the generated documents only.

### 6. S-261 (parent): cost report
Build: one example price file with every price and budget setting present and blank (no price invented); tests of the monthly cost report and budget alert with prices clearly named TEST VALUES; tests of signed-link expiry and cache headers through the local nginx image as a stand-in CDN (skipped without docker).
Tests: `@E2E-548` blank prices say "prices not set"; `@E2E-549` test prices give a cost and a budget warning; `@E2E-550` signed link expiry and cache headers; `@E2E-551` `e2e/media-cost-report.spec.ts` only if an admin screen exists today; if none exists, do not build one: the API test is the evidence and there is no video.

## Untouched
Video serving stays off. Do not release video upload (wave 8 D1). Do not edit `src/components/media/**` (developer 4) or the tracker.
