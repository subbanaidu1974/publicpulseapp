# Wave 8 decisions

Date: 2026-12-14. Every entry below is **lead-decided under the owner's delegation** (the owner asked for the open stories to continue without waiting for him). **None of them has been reviewed by the owner or by counsel**, and each can be overturned by either. Nothing here creates an account, provisions a server or a bucket, or authorises spending.

## D1. Database and first-release scope (S-246)
**Lead-decided under the owner's delegation.**
* **For S-246, these answers count in place of the owner's own** on the points he had deferred (2026-12-08), under that delegation.
* Pilot: self-run MySQL 8.4 on the current VPS.
* Launch: self-run MySQL in Google Cloud, Mumbai.
* No Redis. No video upload in the first release. **No new recurring spend is authorised**: the launch server needs the owner's approval of its cost before anything is created.

Reason: the MySQL container, its users, TLS, backup and restore scripts already exist and have been rehearsed locally, so the pilot costs nothing new. Mumbai keeps resident data in India and matches the storage choice (S-257). Nothing measured so far calls for Redis: the shared limits held on MySQL alone (`docs/DEPLOYMENT.md` section 11).

## D2. Video links and the library cap (S-233)
**Lead-decided under the owner's delegation.**
* Video stays link-only.
* The library cap is the setting `MEDIA_LIBRARY_MAX_ITEMS`, **unset by default**; the recommended value is 30.
* **Criterion change:** upload and transcoding move out of S-233 into S-260. Both stories stay open until their own criteria are met.

Reason: links cost the app no storage or bandwidth. The cap is left unset so that no existing library is cut by an upgrade. S-233 then covers only where media lives and what it costs.

## D3. Video pipeline (S-260)
**Lead-decided under the owner's delegation.**
* Build serving, captions and limits behind a switch that is off by default.
* This undoes the parking of the **build** only (2026-12-08). The **release** of video upload stays parked (D1).
* Approval of a video is tied to a hash of the captions the approver read.
* Each video range request still loads the whole file into memory. **This must be fixed before video serving is turned on.**

Reason: the work can be finished and tested while nothing changes for users, and the owner can switch it on later without a rushed build.

## D4. Retention of media and consultation audio (S-262)
**Lead-decided under the owner's delegation.**
* The existing media retention of 180 days stays.
* Consultation audio retention is a setting, **unset by default**; the recommended value is 180 days after the consultation closes.

Reason: 180 days is what the code and `data/civic/retention-policy.json` already apply. Audio is not deleted on a period nobody has reviewed. Retention periods remain a counsel item.

## D5. What goes in object storage (S-257)
**Lead-decided under the owner's delegation.**
* Consultation audio and photo submissions go in the same private bucket as users' photos: Mumbai, versioning on, old versions expire after 7 days.

Reason: they are personal files of the same kind as the photos the owner already placed there, and one private bucket has one set of rules. No bucket exists yet. Where personal files may be held remains a counsel item.

## D6. Recovery targets (S-273)
**Lead-decided under the owner's delegation.**
* Lose at most 5 minutes of data. Recover within 1 hour.

Reason: this confirms the standing proposal. **No server meets the first target yet.** Point-in-time restore with shipped binary logs was rehearsed on one machine; it has no off-server destination and is not installed anywhere.

## D7. Load target (S-271)
**Lead-decided under the owner's delegation.**
* All four stores on MySQL: 30 mixed requests a second for 10 minutes, and bursts of 300 concurrent requests.
* p95 under 500 ms for reads and under 1.5 s for writes. No 5xx. Intended 429 answers are not counted as failures.

Reason: a concrete pilot-sized target that can be run on one machine, so the load criterion can be tested. It is not a forecast of launch traffic.

**Required before any store is switched to MySQL on a server (S-256):** a wait deadline of about 10 seconds for a database connection, answered with 503. The pool queue is now 5,000 statements with no deadline, so a stalled database leaves requests waiting.

## D8. Read replica and lag (S-268)
**Lead-decided under the owner's delegation.**
* A replica that is more than 5 seconds behind, or stopped, is not read. Replica reads are off by default.

Reason: the owner accepted that a takedown may show for a few seconds (2026-12-08). This puts a number on "a few" and covers the stopped replica.

## D9. Secrets (S-272)
**Lead-decided under the owner's delegation.**
* **Criterion change:** for the pilot, the secrets mechanism is **mounted secret files** (`<NAME>_FILE`). No secrets-manager product is used.

Reason: one server, one operator and no budget for a managed service. Files keep passwords out of `docker inspect` and the process environment. They do not give central storage, access logs or automatic rotation; revisit before launch.
