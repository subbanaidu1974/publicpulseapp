# Media storage: images, audio and videos

Design only. Table definitions are in [DATA_MODEL_MYSQL.md](DATA_MODEL_MYSQL.md) section 5.

## 1. What has to be stored
| Kind | Today | Sensitivity | Size (typical) | Read by |
|---|---|---|---|---|
| Citizen issue photos | AES-GCM encrypted file on local disk (`data/civic-media`) | **High**: can show faces, homes, plates, location | 0.3 to 3 MB after resize | the reporter, the moderator, the assigned officer; public only after moderation and only if the reporter allowed it |
| Photo submissions (people and candidate photos) | encrypted file (`data/photo-submissions`) | Medium: pending review | 0.3 to 3 MB | reviewers; public after approval |
| Consultation audio | local file | High: a voice identifies a person | 0.2 to 5 MB | staff who process it |
| Library and broadcast videos | link to a file on an approved host (no upload) | Public once approved | 5 to 500 MB originals | everyone, many times |
| Posters, source logos, public photos | `public/` in the repository | Public | under 1 MB | everyone |
| Election data (JSON, GeoJSON, tiles) | `data/generated`, 48 MB | Public | 0.1 to 10 MB per file | everyone, cached |
| Raw source data | `data/raw`, 1.4 GB | Not served | | an archive |

## 2. Recommendation
1. **Do not store files in MySQL.** Blobs bloat the buffer pool, slow backups and restores, replicate poorly, cannot be served from a CDN, and make point-in-time recovery of the database enormous. MySQL keeps one row per object.
2. **Use S3-compatible object storage** with two buckets: **private** (citizen photos, audio, originals before approval) and **public** (approved videos, posters, public photos, published datasets).
3. **Private bucket:** no public access, server-side encryption, **plus the existing application-level AES-GCM** for citizen photos and audio, so the cloud account alone cannot read them. Served only through the authorised API (`GET /civic/media/:id/content`), which checks who is asking.
4. **Public bucket behind a CDN** with long-lived immutable URLs (content hash in the key). Videos are delivered as **HLS** (360p and 720p) so a phone on a poor network can play them; the original is kept in the private bucket.
5. **Videos: stay link-only until the owner wants upload.** The first release keeps today's links to approved hosts and YouTube. Upload and transcoding (S-260) are an optional later step, because video egress is the cost that can surprise.
6. **Region:** an Indian region for everything personal (citizen photos and audio). Public content may be served from the CDN's edge network.
7. **Never provider-specific:** use only the S3 API (put, get, multipart, presign, lifecycle, versioning, delete). Then moving provider means copying buckets.

## 3. Options compared
Prices change; **verify current figures with each provider before deciding** (they are deliberately not quoted here).
| Option | Good | Watch for |
|---|---|---|
| **AWS S3** (Mumbai or Hyderabad region) | the standard S3 API; mature lifecycle, versioning, object lock, presigned URLs; MediaConvert for video; CloudFront CDN | egress charges; many billing dimensions |
| **Azure Blob** (Central India) | strong if the rest of the stack is Azure; lifecycle tiers | not S3 API natively; an adapter is needed |
| **Google Cloud Storage** (Mumbai, Delhi) | simple, S3-interoperable mode | interoperability mode has some gaps; CDN setup differs |
| **Cloudflare R2** | S3 API; **no egress fee** (check current terms); CDN and Stream integrated | Indian data location options limited (verify); fewer lifecycle and lock features |
| **MinIO (self-run)** | full control, fixed hardware cost, S3 API | you own durability, scaling, upgrades and backups; not advised before a team exists to run it |
| **Backblaze B2** | cheap storage, S3 API, free egress to partner CDNs (verify) | no Indian region (verify) |

**Proposed default:** S3-compatible storage in an Indian region (AWS S3 Mumbai if the owner has no existing provider), CDN in front of the public bucket. If the owner prefers a different provider the design holds, since only the S3 API is used. The decision is S-257.

## 4. Video options (only if upload is wanted)
| Approach | Notes |
|---|---|
| Keep links only | no storage, no transcode, no egress cost; depends on the host's availability and rules (current behaviour) |
| Managed transcode (MediaConvert, Cloudflare Stream, Mux or equivalent) | no servers to run; cost per minute of video plus delivery; quickest to a good result |
| Own ffmpeg worker on a small queue | cheapest at low volume; we own failures and scaling; uses the jobs and outbox of S-266 |

Recommendation: managed transcode first, since volume is low and staff time is dear; reconsider on measured cost. Output: HLS with 360p and 720p renditions, a poster frame, optional WebVTT captions. Cap on upload size and duration set by the owner; **every upload goes through the existing approval rule** (two-person approval before it is shown to members).

## 5. Rules by purpose
| purpose | who may upload | max size | types | scan | encryption | retention |
|---|---|---|---|---|---|---|
| `issue_photo` | signed-in member, own report | 8 MB in, re-encoded smaller | JPEG, PNG, WebP, HEIC (converted) | virus scan, image decode check, EXIF and GPS removed | app AES-GCM | follows the issue's retention; purged with the issue or on erasure |
| `consultation_audio` | member | 10 MB, 120 s | WebM, MP3, M4A | scan, duration check | app AES-GCM | `CONSULT_AUDIO_RETENTION_DAYS` after close; unset keeps them (recommended 180) |
| `video` | admin, two-person approval to show | owner sets (proposal 500 MB) | MP4, WebM, MOV | scan, probe | SSE in private bucket; public HLS after approval | until taken down |
| `video_poster` | admin | 2 MB | JPEG, PNG, WebP | scan | none (public) | with the video |
| `source_logo` | admin | 500 KB | PNG, SVG sanitised, WebP | scan, SVG scripts stripped | none | with the source |
| `public_photo` | reviewer after approval | 3 MB | JPEG, WebP | scan, EXIF removed | none | until takedown |
Numbers marked proposal are for the owner (S-246, S-257).

## 6. Upload flow
```
client            API                      object storage        worker
  | POST /media/uploads  |                        |                 |
  |--------------------->| check role, caps,      |                 |
  |                      | create media_object    |                 |
  |<---------------------| (pending) + presigned URL                |
  | PUT file ----------------------------------->|                 |
  | POST /media/uploads/:id/complete              |                 |
  |--------------------->| verify size, sha256    |                 |
  |                      | state=uploaded, queue ------------------>| scan, strip EXIF,
  |<---------------------| {media_id, processing} |                 | make variants, encrypt
  | GET /media/:id (poll)|                        |<----------------| state=ready
```
- The presigned URL is single-use, short (10 minutes), bound to size and content type; large files use multipart.
- A file is **not readable** (not even by the uploader) until the state is `ready`.
- A sweeper deletes `pending` rows and their objects after 24 hours and any object without a row.

## 7. Lifecycle
- **Retention:** `retention_until` set from the owning record; a job purges the object, its variants and the row (soft delete first, hard delete after the recovery window).
- **Takedown and erasure:** deleting a report, an account (via the existing erasure outbox) or a moderated item purges its media in the same workflow; the audit log records the purge, not the content.
- **Versioning and backup:** bucket versioning on the private bucket with a short non-current expiry (for example 7 days) so an accidental delete can be undone; cross-region replication of the private bucket only if the owner requires it and residency allows.
- **Cost controls:** per-purpose caps, budget alerts, lifecycle rules moving old originals to a cheaper tier, CDN cache rules, and a monthly cost report (S-261).

## 8. Cost estimate method
Monthly cost is roughly `stored GB x storage price + requests x request price + egress GB x egress price (or CDN price) + transcode minutes x transcode price`. Inputs the owner can estimate: reports per day, share with photos, average photo size after resize, new videos per week, average video length, expected video views, and average bytes served per view (a 720p HLS stream is on the order of a few MB per minute). Prices come from the chosen provider's current list at decision time (S-257); this document does not quote them.

## 9. Migrating what exists (S-259)
Read each encrypted local file, verify it decrypts, write it to the private bucket with a `media_object` row (copying its hash and retention), point the owning row at `media_id`, then verify counts and checksums before removing the local copy. Run twice (a dry run first); keep the local copy for a rollback window.

As built: `npm run media:migrate -- --apply` sets `media_id` on the photo submission or consultation recording it copied (an issue's `photo_ref` already is `media:<id>`). The serving routes read the copy first and fall back to the local file (section 13); local copies are removed only by the separate finalize step. The job `mediaErasedPurge` removes a copy whose owning row is gone or whose submission is no longer approved (`server/media/owners.ts`); two cases are held for that source instead, and audited when the hold starts or changes (and once more after a restart):

* The owner table has no rows at all while copies are due to go, as with a new or wrong database. There is no override. It also holds when the last rows of a table were removed on purpose; those copies stay until the table has a row again.
* More than 200 copies would go in one run. To allow it, first confirm that the app is on the right civic database and that the rows really were removed, then set `PP_MEDIA_OWNER_PURGE_ALLOW` to the source (`issue_media`, `photo_submission` or `consultation_audio`; comma separated), restart, wait for one run, and remove the setting.

A source whose table cannot be read is left alone and counted as failed. No code path deletes an issue or a consultation, so there is nothing to purge for those. The consultation audio retention rule is still not decided.

## 10. Not decided here
Provider and region, whether video upload is in the first release, size caps, CDN vendor, the scanner (a managed scanning service or a self-run ClamAV worker), and cross-region replication. These are S-246, S-257, S-260 and S-261. Owner answers so far (provider Google Cloud Storage, users' photos only, local folder until launch) are in [DECISIONS.md](DECISIONS.md).

## 11. What is built (S-258, partly)
`server/media/` implements sections 5 and 6 behind `MEDIA_UPLOADS_ENABLED=1` (off by default):
- `ObjectStore` (put, get, head, delete, list, presigned put and get) with two adapters chosen by `MEDIA_OBJECT_STORE`: `local` (a folder, the default) and `s3` (any S3-compatible bucket, section 20). Production refuses to start with uploads on and the local store.
- Two-step upload: `POST /civic/media/uploads`, `PUT` to the returned URL (single use, 10 minutes, bound to size and type), `POST /civic/media/uploads/{id}/complete`, then `GET` / `DELETE /civic/media/{id}` and `GET /civic/media/{id}/content`.
- At completion: size and sha256 against the declaration, type from the content, scan, metadata removal (JPEG, PNG, WebP, MP3 ID3, MP4 and QuickTime `udta`/`meta`/`uuid` boxes), application AES-GCM for `issue_photo` and `consultation_audio`. Nothing is readable before `ready`.
- `media_object` and `media_variant` live in a separate content database (`civic.content.db`, or MySQL via `MEDIA_DB_URL`), never in the identity store.

Also in `server/civic/media/`: a **simulator of an S3-compatible bucket** (`s3Simulator.ts`), a **scanner simulator** (`scannerSim.ts`) and **thumbnails** (`thumbnails.ts`, off unless `MEDIA_THUMBNAILS=1`). With an S3-type store the client sends the file straight to the bucket, so quarantine holds the **plain** file until completion; the adapter then removes every version of it. Give the bucket server-side encryption (`MEDIA_S3_SSE`) and a short lifecycle rule on `quarantine/`.

Not built, or weaker than the table above:
- The default scanner is the built-in heuristic one, **which is not a virus scanner**. `MEDIA_SCANNER=clamd` adds a clamd adapter (section 21); no daemon is installed or has been run.
- No image re-encoding; thumbnails only for PNG and only when switched on; WebP and HEIC issue photos must be converted on the device. SVG logos are refused (no sanitiser).
- Audio duration is not checked. Tags inside WebM containers are not rewritten, nor are timed metadata tracks inside MP4 media data. Video is not probed.
- The local store takes at most `MEDIA_LOCAL_MAX_BYTES` (64 MB). An S3 store takes one presigned PUT (the S3 limit of a single PUT is 5 GB), or, with `MEDIA_MULTIPART_UPLOADS=1`, a file larger than one part goes up in parts (section 23). The server writes large objects in parts. Completion holds the whole file in memory.
- With an S3 store a browser must be allowed to reach the bucket: the page policy (`connect-src`) does not include it yet and the bucket needs a CORS rule. No front-end uses these uploads today.
- Owning records (issues, consultations) do not point at media objects yet, so `owner_item` is refused for member uploads and a private citizen file is readable by its uploader only.
- The scan runs inside the completion request unless `MEDIA_SCAN_QUEUE=1`, which moves it to a queue (section 23).

## 12. Retention and purge (S-262, partly)
`server/media/purge.ts`, job `mediaPurge`, hourly. It also runs when uploads are switched off but a content database exists, so retention never stops silently.
- Each row has a `retention_until` taken from an existing rule: `issue_photo` the issue-media period (180 days today, `data/civic/retention-policy.json`). Consultation audio has its own setting, below; unset, it is kept until taken down. Published material is kept until taken down. **No new retention period was introduced.**
- Past its date a ready object is soft-deleted (unreadable). A citizen's private file is then removed at once (as issue media today); material an administrator published keeps `MEDIA_RECOVERY_DAYS` (default 7, the example in section 7) before its bytes go.
- Uploads that never became ready (waiting, stuck while scanning, rejected) are purged after the existing unattached window (24 hours).
- Orphan sweeper: objects older than that window that no row refers to. It stops and reports (`orphansHeld`) when the table is empty or more than 200 would go, since that points to the wrong database rather than leftovers.
- `purgeMediaNow(id)` is the takedown purge: bytes and rows at once. The audit log records ids and counts (`media.purge`, `media.purged`), never content.
- On a versioned bucket every removal deletes **all versions and delete markers** of the key (section 20), so a purge, takedown or erasure leaves nothing behind in the bucket. 
- **Media goes with its issue.** A code path that deletes an issue calls `removeMediaOfIssue` (file, rows and stored copy); none deletes one today. The hourly issue-media purge also compares the tables, but by default only logs how many uploads have no issue row: a fresh or partly restored issue table looks the same and removal cannot be undone. `PP_ISSUE_MEDIA_ORPHAN_PURGE=1` makes it remove them; it then still holds when the issue table is empty or more than 200 would go (`PP_MEDIA_OWNER_PURGE_ALLOW=issues` lifts the limit). Set it only after checking the table is complete. A takedown keeps the row and removes nothing.
- **Recordings go with their consultation** through `removeConsultationAudio` (`server/civic/consultations/staff.ts`). No code path deletes a consultation; one that does must call it first (the foreign key requires it).
- **Consultation audio retention:** `CONSULT_AUDIO_RETENTION_DAYS`, unset by default (kept), recommended 180 days after close. Job `consultationAudioRetention`, hourly: file, row and stored copy. A counsel figure replaces the recommendation.
- **Submitted photos stay private** in the bucket: their copies are under `private/` and are served by their own route, never by a public link.

## 13. Migration tool (S-259, partly)
`npm run media:migrate` (`scripts/media-migrate.ts`, logic in `server/media/migrate.ts`). Dry run unless `--apply`; `--source issue_media|photo_submission|consultation_audio`, `--limit N`, `--json`, `--rollback`.
- **Dry run** opens every row and file, decrypts, and checks size and sha256 (issue media have no recorded hash: the AES-GCM check and the recorded size stand in). It writes nothing.
- **Apply** writes the object, reads it back and compares the checksum, then adds a `ready` row whose `source_ref` names where it came from. A second run reports everything as already done (and flags a source that changed since). After an apply every copied object is re-read and compared with its recorded sha256.
- **Rollback** removes the copied objects and rows and clears `media_id`. It never deletes or changes a local file, and it **keeps** a copy whose owning row still exists while the local file is missing or differs (after finalize that copy is the only one).
- **Serving** (`server/media/serve.ts`): the issue media route, the profile photo, the officer letter, the consultation recording, the admin view of a submitted photo and the public photo of an approved submission (`/photos/upload-<id>`, whose approval check is unchanged) read the copy first and fall back to the local file when there is no copy or it cannot be read or does not match its checksum. A copy that was taken down or erased is not served from either, and nothing is served when the content database cannot say whether it was. Purging such a copy removes its bytes and keeps a tombstone row (`deleted`, no object) while the owning row exists, so the local file cannot come back; rollback keeps it too, and it is dropped once the owning row is gone. Access checks are unchanged.
- **Finalize** (`--finalize`, a dry run unless `--apply`; `server/media/finalize.ts`) removes a local file only when its copy is `ready`, the local file still matches it, the stored object read back now matches it, and the copy is at least `--window-days N` (or `MEDIA_ROLLBACK_WINDOW_DAYS`) old. **There is no default window** (for the owner to decide). A source is finalized only if every route that reads it asks the store (`SERVED_FROM_STORE`). When a finalized photo stops being approved, the job that removes its public copy writes the local file back first. The server must run with the same object store and content database, or the finalized files cannot be served; take `npm run media:backup` first, since the civic backup does not hold the object store.
- Skipped on purpose, with a count: voice notes (no purpose, so their local files are never removed), uploads not attached to a report (the existing purge removes them within a day), rows past their retention date, submissions that are not approved (public material only; pending and rejected photos have no private home here). Upload type rules are not applied to files that already exist. Consultation audio is plain on disk today and is encrypted in the store.
- Writing steps are refused in production on the local-folder store. Rehearsed (dry run, apply, verify, rollback, apply, finalize) on made-up files against a local MinIO with versioning (`tests/civic/media.minio.test.ts`); it has **not** been run on real data.

## 14. Delivery, caching, CSP and cost report (S-261, partly)
- Public objects have keys `public/<sha256>-<id>.<ext>`: the bytes under a key never change. `GET /civic/media/{id}` returns `url`: `<MEDIA_PUBLIC_BASE_URL>/<key>` when that is set (cached for a year by whatever sits in front; a takedown then needs that cache purged), otherwise a signed link to `GET /civic/media/blob` that is the same for everyone within an hour, valid one to two hours, answers `Cache-Control: public, max-age=<time left>, immutable`, and is checked against the row each time (a takedown ends it at once). Private objects have no such link: only `GET /civic/media/{id}/content` after an authorisation check.
- `buildCsp` adds the origin of `MEDIA_PUBLIC_BASE_URL` (https, no credentials or query) to `img-src` and `media-src` and nowhere else. **Nothing new is allowed by default.**
- Per-purpose size caps are in `server/media/purposes.ts` and can be set with `MEDIA_MAX_BYTES_<PURPOSE>`.
- `GET /civic/media/admin/usage` (admin) and a daily job report stored bytes and object counts per purpose (measured), and costs worked out from inputs the owner supplies: storage price per GB-month, egress price per GB, expected egress GB per month, a monthly budget and a stored-GB budget. **No input has a default**; whatever depends on a missing one is shown as `"not set"`, and a total built from only some inputs is marked `partial`. Past `MEDIA_BUDGET_ALERT_PERCENT` (80) of a budget the report lists a warning, at the budget "over"; the daily job writes an audit entry with the kinds only.
- Not built: a CDN (none is chosen), measurement of bytes actually served (egress is an estimate input), cache purge on takedown.

## 15. Admin media API v2 (S-269, partly)
Library videos are broadcast items (`/civic/videocast`) whose file is a `video` media object. What members see is still decided by the existing rules: the item starts `pending`, a **different** admin approves it with `POST /civic/videocast/admin/{id}/approve`, a recall or silence window works as before. Routes added (all behind `MEDIA_UPLOADS_ENABLED=1`):

| Route | Who | Second factor |
|---|---|---|
| `GET /civic/media/admin/library-videos?limit&cursor` | admin | no |
| `POST /civic/media/admin/library-videos` `{media_id, title_en, credit, confirm_neutral, confirm_rights, ...}` | admin | yes (`x-totp-code`) |
| `POST /civic/media/admin/library-videos/{videoId}/replace` | admin | yes |
| `POST /civic/media/admin/library-videos/{videoId}/takedown` `{note?, purge_now?}` | admin | yes |
| `GET /civic/media/admin/videos/{videoId}/transcode` | admin | no |

Uploading the file is the ordinary two-step upload with `purpose: "video"` (admin only). A ready, registered file is playable by any signed-in member only while its item is **live** (`GET /civic/media/{id}/content`, with `Range` support); the item's `media_url` is that path. A **replacement is a new pending item** with its own approval, so a file is never swapped under an approved item; the old item stays until taken down. A takedown recalls (or refuses) the item, makes the file unreadable at once and purges the bytes after the recovery window, or now with `purge_now`. Every change is audited (`media.library.*`).
- **Transcode state** is a field (`queued`, `running`, `ready`, `failed`). With no transcoder configured (the default) it stays `queued`, `transcoder` is `"not_configured"`, the original file plays and `renditions` is empty. Section 16 describes the queue that changes it.
- Two small additive changes in `server/civic/videocast/index.ts`: `Bad` is exported and `createVideo` takes an optional `trusted` file address (a file this server holds), so the broadcast text rules and pending limit are reused rather than copied.

## 16. Video processing queue (S-260, partly)
Code: `server/media/transcode/` (`args.ts` argument builder, `transcoder.ts` interface and adapters, `queue.ts` queue and job `mediaTranscode`). **Off by default**: with `MEDIA_TRANSCODER` unset nothing is processed.
- **`Transcoder` interface**: `run(inputFile, outDir)` writes `360p/index.m3u8`, `360p/segNNNNN.ts`, the same for `720p`, and `poster.jpg`. The queue checks that layout (and refuses any other file) before it stores anything.
- **Adapters.** `fake` (development and tests): writes small files marked "FAKE TRANSCODE - NOT VIDEO"; production refuses it. `ffmpeg`: runs the fixed command lines of `args.ts` through `MEDIA_FFMPEG_PATH` (an absolute path the owner approved; never searched for, never downloaded). **No ffmpeg exists on the development machine, so the ffmpeg adapter and the argument lists have never been run against a real encoder.** Tests prove the shape of the arguments (fixed presets, `-protocol_whitelist file`, no metadata, paths checked, no shell) and drive the adapter with a stand-in program runner. The bit rates and `crf` values are proposals, not measured.
- **States** are the `transcode_state` of `media_library_video`: `queued` -> `running` -> `ready`; a failed run returns to `queued` until 3 attempts are used, then stays `failed` with a short reason (no file content). A run that sat in `running` for 6 hours (its server died) is requeued the same way. Each video is claimed with one conditional UPDATE, so two servers never process the same row; the job itself runs under dev2's lease (`runExclusive`) like every registered job.
- **Gates**, in order: a transcoder is configured; the file is `ready`; the broadcast item has been approved by a second administrator (status `live`). Unapproved, refused or recalled material is not processed.
- **Storage.** Output keys are `private/<media id>.hls/<label>/...` and `private/<media id>.hls/poster.jpg`. Variant rows exist for the two playlists (`hls_360p`, `hls_720p`; `size_bytes` counts the whole rendition) and `poster`. The purge removes everything under the `.hls` prefix with the original, and the orphan sweeper treats those keys as known while the object has a row. A video taken down while it is processed leaves nothing behind.
- **Not built:** serving renditions or the poster to members (no player change, no route), captions, a real encode, duration and size limits beyond the existing upload cap (the argument builder accepts `maxSeconds`, nothing sets it), the S-246 decision whether video upload is wanted at all. Serving routes are deliberately left out until that decision is made.

**What members are served today** (checked with the fake transcoder only):
- `GET /civic/media/videos` (S-270) lists approved library videos with `renditions: []` and `duration_ms` null (no duration is stored). With `MEDIA_VIDEO_SERVING` off (the default) `poster_url` and `manifest_url` are null too, also after processing, and the answer and its ETag are the same before and after. With it on, an uploaded video carries the signed `media_url`, `poster_url`, `manifest_url` and captions of section 16; the address changes once an hour, and so does the ETag. A takedown changes body and ETag either way. Only the stand-in transcoder has ever run.
- For an uploaded video the only link is `media_url`, the original file at `GET /civic/media/{id}/content` (signed-in members, only while the item is live). It is not a signed, expiring link.
- `DELETE /civic/media/{id}` refuses (409 `library_video_in_use`) while the file belongs to an item that is waiting or live, so no listed item points at a missing file. Use the takedown; after a recall or refusal the file may be deleted directly.
- **Untested:** a real encode (no ffmpeg), playback in a player, a CDN (none is chosen).

## 17. Account erasure of media (S-262, wave 2)
Code: `server/media/erasure.ts`. A member's files (issue photos, consultation audio) are owned by a keyed pseudonym per upload, and the identity store's encrypted `issue_links` of kind "media" lead back to them. The existing erasure subject provider of the issues store already returns those pseudonyms, so media needed one more store hook on the erasure outbox:
- **Step 1, in the outbox (`media.objects`, registered on the `issues` store):** one UPDATE on the content database marks every object owned by a pseudonym as erased (owner replaced by the constant `erased`, state `deleted`). The file is unreadable and unlinked at once. No file is touched inside the hook (it runs in a store transaction). It is idempotent and throws when the content database is unreachable, so the outbox row stays and is retried.
- **Step 2, the bytes:** job `mediaErasedPurge` (every 5 minutes) removes the bytes, renditions and rows of erased objects; the hourly `mediaPurge` does the same (a citizen's file has no recovery window). The audit log gets `media.erased` and `media.purge` with counts only.
- **Synchronous drain refuses.** The synchronous `drainErasureOutbox` cannot reach the content database, so while one is in use the media hook throws and the outbox row stays pending (`pending_cross_store: true`); nothing is reported done while media was skipped. The HTTP erasure (`deleteAccountAsync`) uses the asynchronous drain. **Changed in `server/civic/jobs.ts`:** the `retryErasureOutbox` job (and its claimed form) now calls `drainErasureOutboxAsync`, so the retry works with media; the job's result is a promise now (two existing tests gained an `await`). Scripts and tests that call the synchronous `deleteAccount` while a content database exists will see the row stay pending.
- **Not covered:** admin-published material has no person link by design (not erased with an account). Moving the owning rows (issue, consultation) to point at media ids, and so erasing through them, is a separate step. The S3 adapter removes every version; a content backup taken before an erasure still holds the file until it rotates out (section 19).

## 18. Upload completion and Idempotency-Key (S-265 for S-258)
`POST /civic/media/uploads/{uploadId}/complete` accepts an optional `Idempotency-Key` (a UUID) through dev4's `idempotent()` middleware (`server/http/idempotency.ts`; the key store, its 24-hour keeping and the encrypted saved answer are that module's). A client that lost the answer repeats the call with the same key and receives the saved answer (`Idempotency-Replayed: true`) instead of `409 already_completed`; the scan, the storage and the `media.ready` audit entry happen once. Without the key nothing changes. Only completion has it: the first step (`POST /uploads`) is not repeated blindly (it spends the daily upload allowance) and the file upload to the signed URL is already single-use by design. The saved answer carries no person id (the row key is a keyed hash of person, route and key). The change is one middleware in `server/media/router.ts`; the route and its authorisation label are unchanged.

## 19. Backup of the content store (S-258, S-262 wave 2)
`npm run media:backup -- backup|verify|drill|restore` (`scripts/media-backup.ts`, logic in `server/media/backup.ts`). It backs up what the four-store civic backup (`npm run backup`) does not hold: the **content database** and the **object store**. It reuses the civic backup's key (`CIVIC_BACKUP_KEY`) and file format, and for a MySQL content database it calls dev2's `backupDatabases` (S-273) rather than a second dump tool.
- **A set** is `media-<stamp>.manifest.json`, `media-<stamp>.db.enc` (a consistent SQLite snapshot made with `VACUUM INTO`, encrypted) and, in a shared pool `media-objects/`, one encrypted file per object named by a checksum of its key and content. An object that has not changed is written once and shared by every later set, so a daily backup costs the new objects only. Quarantine (uploads still waiting) is not included.
- **MySQL content database (`MEDIA_DB_URL`):** with `MYSQL_BACKUP_URL` (and `MYSQL_BACKUP_CONTAINER` to run the tools through `docker exec`) the set also holds a `mysqldump` set named in the manifest; restore it with `npm run backup:mysql -- restore`. Without them the manifest says in plain words that the database is NOT in the set.
- **verify** checks every file against the manifest and decrypts it. **drill** restores into a temporary folder and checks that row counts equal the manifest's, every `ready` object and variant has its file, and a file whose checksum the database knows (not application-encrypted) hashes to it. **restore** refuses a non-empty folder and writes nothing unless the whole set verifies.
- **Rotation** keeps the newest 14 sets (`--keep`) and then deletes pool files no remaining set names.
- **Erasure and backups.** A file removed by account erasure stays in older sets until they rotate out (at most 14 sets with the default), the same as the civic backup keeps an erased person's rows. After a restore, erasures made since the set was taken must be replayed (the runbook step for the civic stores applies). How long sets may be kept for personal files is for the owner and counsel (S-262).
- **Verified:** SQLite sets on temporary folders (round trip, tamper, wrong key, rotation, drill finding a missing file and a wrong checksum); a real `mysqldump` of a `pp_dev5_*` database in the `pp-mysql` container restored into a second database with equal rows. **Not verified:** a backup of an S3-compatible bucket, a provider bucket, a point-in-time restore of the content database (needs `mysqlbinlog`, see S-273), a restore on a second machine, scheduling (no job runs it; run it from the operator's scheduler).

## 20. S3-compatible adapter (S-258, S-262)
`server/media/s3Store.ts`: no dependency (SigV4 with node crypto, fetch), selected by `MEDIA_OBJECT_STORE=s3` and the `MEDIA_S3_*` settings in `.env.example`.
- put (multipart above `MEDIA_S3_PART_BYTES`, aborted on failure), get, head, list, list versions, delete, presigned put and get, optional `x-amz-server-side-encryption`.
- The presigned upload URL signs the content type, the content length (and the encryption header), so the bucket refuses another type or size. As with any presigned URL it is not single use; the checksum at completion protects the content.
- `delete` removes every version and delete marker of exactly that key. A provider that answers "not implemented" to the version listing gets a plain delete; any other failure (including a missing `ListBucketVersions` or `DeleteObjectVersion` permission) keeps the row for the next run. Bucket versioning therefore protects only against accidents outside this application; the recovery window after a takedown is the database soft delete.
- Bucket rules: versioning and removal of old versions after 7 days are set and checked by `npm run media:bucket` (reads only; `-- --apply` sets what is missing and never replaces lifecycle rules it did not make). The operator still sets: no public access, abort incomplete multipart uploads, expire `quarantine/` after a day. The one bucket is private and holds consultation audio and submitted photos (under `private/`).
- The script is proven on a local MinIO (rules written and read back; the expiry itself takes 7 days and was not observed). Google Cloud Storage uses its own lifecycle format, so this script is not expected to set that rule there; set it with the provider's tools and check it.
- Public objects are served through this site's content route, or from `MEDIA_PUBLIC_BASE_URL` when a CDN is set.
- **Tested** against a local MinIO with versioning and SSE (`MEDIA_TEST_S3_*`; the suite is skipped without them). **Not tested** against any provider: the owner's choice (Google Cloud Storage, DECISIONS.md) has its own interoperability mode, whose version listing differs and must be checked before use.

## 21. Virus scanner adapter (S-258)
**Run against a real ClamAV on 2026-12-17** (`clamav/clamav:stable`, started locally with its signature updates off, so the bundled signatures were used): a clean picture passes, the EICAR test string is reported as `virus_found`, an unreachable daemon refuses the upload (503, stays pending), and a real upload through the media service ends `ready` with a thumbnail (E2E-715, E2E-717; both skipped unless `MEDIA_TEST_CLAMD_ADDR` is set). Not done: a clamd of your own with current signatures and the `freshclam` update job on the server.

**Thumbnails with a real image library (S-258):** `MEDIA_THUMBNAILS=1` with `MEDIA_THUMBNAILER=sharp` makes JPEG, PNG and WebP thumbnails with the sharp library (E2E-716; no metadata is kept). Off by default; without it only PNG gets a thumbnail. sharp adds about 63 MB to the image (924 MB to 987 MB) and loads its native code only when a thumbnail is made.

`server/media/clamd.ts`: clamd `INSTREAM` over TCP or a unix socket, chosen by `MEDIA_SCANNER=clamd` and `MEDIA_CLAMD_ADDR`, installed for every upload path that uses the media scanner interface. The built-in checks run first. It fails closed: only `stream: OK` passes; no daemon, a timeout, the size limit or any other reply refuses the upload with 503 (a media upload stays pending and can be completed later). Set clamd's `StreamMaxLength` to at least the largest upload cap. **Tested only against a fake daemon**; no ClamAV is installed, and who runs one is for the owner (S-246, S-257).

## 22. Video for members (S-260, S-233), off by default
`MEDIA_VIDEO_SERVING=1` turns on `server/media/videoServe.ts`. Unset, its routes do not exist, members are listed what they were before and no length limit applies.
- **Captions:** one WebVTT per language (en, te) for any broadcast item, a linked file or a stored one. Only the administrator who proposed the item sets or removes them (second factor), and only while it waits for approval. The approving administrator reads them on the approval screen, and the approval carries a hash of what was read (`captions_hash`): an item with captions cannot be approved without it, nor after they change (409 `captions_changed`). The comparison is made just before the approval is written, not in one transaction with it. No links, code or ID requests, or party choice; no style or region blocks; at most 60,000 bytes. They are kept in the content database (`media_caption`).
- **Serving:** a video element cannot send the session header, so members are listed signed addresses, `/api/v1/civic/media/play/<token>/<videoId>/...`, valid one to two hours, for that item only, checked against the item on every request (a recall or takedown stops them at once). Whoever holds an address can use it for that time, and it appears in request logs. Stored file (`original`, with ranges), `master.m3u8`, the 360p and 720p playlists and segments, `poster.jpg`.
- **Player:** HLS is offered first where renditions exist; a browser that cannot play it takes the file. No player library is added.
- **Limits:** `MEDIA_VIDEO_MAX_SECONDS` (default 180) on registering an upload, read from the MP4 or WebM header (what the file says, nothing is decoded; a file that does not say is refused). Size: `MEDIA_MAX_BYTES_VIDEO`. Library count: `MEDIA_LIBRARY_MAX_ITEMS` (unset; recommended 30), which works with the switch off too. A replacement upload does not count against it (one per item), so the library can be over until the old item is taken down.
- **Not done:** no real encode has been run (only the fake transcoder; no ffmpeg), so HLS has never been played in a browser. A range request reads only the bytes asked for (section 24, S-303), which was the condition wave 8 D3 set before the switch is turned on; the switch itself stays off by default. There is no CDN. The admin screen uploads captions but not video files (link-only is the product decision).

## 23. Uploads in parts and the scan queue (S-306), both off by default

**Uploads in parts** (`MEDIA_MULTIPART_UPLOADS=1`, S3 store only). A file larger than one part (`MEDIA_S3_PART_BYTES`, at least 5 MB, and large enough to stay within 10 000 parts) gets a ticket with `multipart` (part size, count and one signed address per part, `url` empty) in place of one upload address. The size of each part is part of its signature, so the bucket refuses any other. The client sends the parts and then completes with `POST /uploads/{id}/complete` and a body `{"parts":[{"number":1,"etag":"..."},...]}`; the bucket joins them, and from there the upload is an ordinary one (hash, type, scan). A wrong or incomplete list answers 400 `parts_invalid` (or 409 `parts_not_joined`) and leaves the upload open. `POST /uploads/{id}/abort` (the owner, only before completion) throws the parts and the quarantine copy away. The hourly job `mediaMultipartSweep` aborts an upload nobody finished after the unattached window (24 hours) and any bucket-side upload no row knows; the hourly purge aborts the open upload of a row it removes. Parts of an unfinished upload cost storage and do not appear in a plain object listing, so a bucket should also carry a lifecycle rule that aborts incomplete uploads (S-257). Real MinIO tests: `tests/media/multipart.minio.test.ts` (skipped without MEDIA_TEST_S3_*).

**Scan queue** (`MEDIA_SCAN_QUEUE=1`). Completing an upload only queues it: the request answers **202** `{"media_id":"...","state":"scanning"}` and the client polls `GET /{id}` (`state`: `scanning`, then `ready` or `rejected`; `reason` and a plain `message` say why). A worker (`mediaScanQueue` job every minute, and one run started when a file is queued) does what the request did before. Each queued upload has its own scan state in `media_scan`: `pending` (waiting, or waiting for a retry), `clean` (the file became `ready`), `infected` (the scanner refused it), `failed` (no verdict was reached, or the file was not what was declared). **Fail closed:** nothing is readable until `ready`, and `ready` follows only from `clean`. A scanner that is down, slow or throws earns a retry after 1, 2, 4, 8 minutes (`MEDIA_SCAN_MAX_ATTEMPTS`, default 5) and then `failed`: the file is rejected with reason `scan_failed` and stays hidden. A claim left by a dead server is taken over after 15 minutes. The scanner is whatever is installed (heuristic, clamd, or the SIMULATED one: `MEDIA_SCANNER=simulated`, with `MEDIA_SCANNER_SIM_DELAY_MS`, refused in production, finds a file infected only when it carries a marker string). No real scanner has been run.

## 24. Range requests (S-303)

`range.ts`. A request with `Range` reads only those bytes: the local store opens the file at the offset (`getRange`), the S3 store sends a `Range` request and streams the answer, and the response is piped, never gathered, so a 500 MB video seeks as cheaply as a small one. A start past the end, a reversed range or a zero-length suffix answers 416 with `Content-Range: bytes */size`; a header that is not a bytes range is ignored (200, the whole file, streamed); a request without `Range` is unchanged (200, ETag and 304 for public files). A file sealed by app-level encryption (a citizen's photo or recording) cannot be read in pieces and is still opened whole: those are small. A store without `getRange` (the in-memory simulator and test stubs) is read whole, by range.ts. Tests: `tests/civic/media.range.test.ts` (local store, a 200 MB invented file with memory growth under 48 MB; measured about 11 MB) and `tests/media/range.minio.test.ts` (S3, skipped without MEDIA_TEST_S3_*).

## 25. Run sheet for the production move (S-259)

For the operator. **Nothing in it has been run on production**; it was written from the tool as built and from the SYNTHETIC rehearsal (`npm run` is not needed: `npx tsx scripts/media-rehearsal.ts --count 5000 --out <folder>/SYNTHETIC-media-migration-rehearsal.md`; its times belong to the machine it ran on and are not a forecast). Blanks are for the owner.

Before: an S3-compatible bucket exists with the rules of section 20 (and, for Google Cloud Storage, the checklist printed by `npx tsx scripts/media-bucket.ts --gcs-checklist`, unproven); the owner approved the cost; `MEDIA_OBJECT_STORE=s3` and the `MEDIA_S3_*` settings are set on the server; a backup of the civic databases and of the media folders is taken and a restore of it has been tried.

1. **Dry run.** `npx tsx scripts/media-migrate.ts`. Reads every row and file, writes nothing. Read the counts: seen, would migrate, skipped (with reasons), failed. Any failed row is looked at before going on.
2. **Trial.** `npx tsx scripts/media-migrate.ts --apply --limit 20`. Open a few of the photos on the site.
3. **Apply.** `npx tsx scripts/media-migrate.ts --apply`. Safe to run again if it stops: a second run finds what is done and carries on. Expect the last line "all checksums match"; any MISMATCH stops the move.
4. **Compare.** Rows in the content database against files seen in step 1; objects in the bucket against rows. The numbers must agree.
5. **Rollback window.** The site now serves the copy and keeps the local files. Length of the window: **______ days (the owner decides; the tool refuses to remove local files until it is stated)**.
6. **If something is wrong during the window.** `npx tsx scripts/media-migrate.ts --rollback` removes what the tool copied and clears `media_id`; local files were never touched, so the site serves them again.
7. **After the window.** `npx tsx scripts/media-migrate.ts --finalize --window-days <N>` for the dry run, then add `--apply` to remove local copies that read back right from the bucket. After this, the bucket copy is the only copy: the backup of section 19 must be running first.

Stop signs: a failed count that does not fall on a second run, any checksum mismatch, the bucket answering errors, or the disk or the bill growing faster than step 1 said.

## 26. Cost report inputs (S-261)

`server/media/media-prices.example.env` names every price and budget setting and leaves every one **blank**: no price is invented. While a price is blank the usage report (`GET /civic/media/admin/usage`, and the daily budget check) says "prices not set" and raises no alert that depends on it. A signed public link is the same for everyone for an hour and is sent with `public, max-age=..., immutable`, so a caching proxy keeps it; an expired or altered link is refused with 403 and not kept (`tests/media/cdn.nginx.test.ts`, which uses the nginx image already on the machine as a stand-in for a CDN, runs only with `PP_DEV2_DOCKER=1`, and says nothing about a real CDN). There is no admin screen for the report, so none was built: the API tests are the evidence.
