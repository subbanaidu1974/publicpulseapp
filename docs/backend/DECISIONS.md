# Backend decision record (S-246)

**Updated 2026-12-14.** The points the owner had deferred were decided by the lead under the owner's delegation ([WAVE8_DECISIONS.md](../decisions/WAVE8_DECISIONS.md), D1). The owner and counsel have not reviewed those decisions. This records choices only; nothing is provisioned, bought or changed by it.

| Question | Decision now | Who decided | Revisit |
|---|---|---|---|
| Where the database runs, pilot | Self-run MySQL 8.4 on the current VPS | Lead, delegated (D1) | Before launch |
| Where it runs, launch | Self-run MySQL in Google Cloud, Mumbai | Lead, delegated (D1) | Before provisioning |
| Managed or self-run | Self-run for both | Lead, delegated (D1) | Before launch |
| Monthly budget | **No new recurring spend is authorised.** No ceiling is set | Lead, delegated (D1) | The owner approves the launch cost before anything is created |
| Redis | No | Lead, delegated (D1) | If a load test shows the need |
| Video upload in the first release | No. Video stays as links. The S-260 build continues behind an off-by-default switch (D3) | Lead, delegated (D1, D3) | When the owner wants video upload |

**The owner's own answers of 2026-12-08**, kept as given:

| Question | Decision | Revisit |
|---|---|---|
| Where the database runs | **Stays on the VPS for now.** Plan the move to an Indian region for launch. | Before launch |
| Provider for the Indian region | Not chosen | Before launch |
| Managed or self-run MySQL | Not chosen for the Indian region | Before launch |
| Monthly budget ceiling | Deferred by the owner | Before anything paid is provisioned |
| Redis cache | Deferred by the owner. None is added meanwhile. | After a load test (S-268, S-271) |
| Video upload in the first release | Deferred by the owner. Video stays as links meanwhile. | Before S-260 goes further |

## What this means now

* The app on the VPS still uses SQLite. This decision does not install MySQL there or switch the app over (S-256).
* The VPS site is staging: **no real resident data on it** (`docs/DEPLOY_IONOS.md`). So the move to an Indian region has to be finished before the first real resident's data is collected, not after launch.
* The move needs time ahead of launch: choose the provider, provision, rehearse the cutover (S-256) and run a restore drill (S-273).
* Server location and any cross-border copy of backups remain counsel items.
* Object storage (S-257) is a separate decision, recorded below.

# Object storage decision record (S-257)

Owner's answers, 2026-12-08. Choices only; no account, bucket or key is created by this record.

| Question | Decision | Revisit |
|---|---|---|
| Provider | **Google Cloud Storage**, through its S3-compatible mode (the design uses only the S3 API) | When the adapter is built |
| Region | Owner said location does not matter. The proposed default stays an Indian region (Mumbai or Delhi) for personal files. | Counsel (below) |
| Until launch | Staging keeps uploaded files in the **local folder on the VPS**. The S3 adapter is built later against the chosen provider. | Before launch |
| Bucket rules | **Accepted as proposed:** private bucket with versioning (deleted versions kept 7 days), no copy to a second region | Only if counsel or the owner requires a copy |
| What goes in storage | **Only users' photos. No media files.** | See open points |
| Cost ceiling | No figure set; scoping storage to users' photos keeps the use small. The budget stays open (as in S-246). | Before anything paid is created |

## What this means

* **Private bucket only at first.** Media files (videos, library material, posters) are not stored, which matches video staying as links (S-246). The public bucket and CDN from `MEDIA_STORAGE.md` are not needed until media files are wanted; the bucket rules for that bucket are accepted but not exercised.
* **Google's S3-compatible mode has some gaps** (noted in `MEDIA_STORAGE.md` section 3). Before the adapter is written, check that presigned uploads, multipart upload, versioning with a non-current expiry and lifecycle rules all work in that mode. If one does not, a GCS-native adapter is the fallback.
* **Where citizens' photos are held is still a counsel item** (DPDP Act, `docs/DEPLOY_IONOS.md`). "Location does not matter" is the owner's preference; this record does not replace counsel's view. Until counsel answers, the safe choice is an Indian region at no known extra cost.
* The existing application-level encryption of citizen photos stays, so the cloud account alone cannot read them.

## Open points

**2026-12-14, lead-decided under the owner's delegation (WAVE8_DECISIONS.md, D5):** consultation audio and photo submissions go in the same private bucket (Mumbai, versioning, old versions expire after 7 days). Nothing is provisioned. The first point below is the record of 2026-12-08.

**2026-12-21, decided by the owner (replaces D6 for the pilot):** recovery targets are at most 24 hours of data loss (set 2026-12-19) and at most 4 hours to recover (set 2026-12-21), with bucket retention kept at 24 hours. D6's 5 minutes and 1 hour no longer apply to the pilot; they stay as the aim if the MySQL path is ever used. See `docs/BACKUP_SQLITE.md`.

**2026-12-24, decided by the owner:** with the MySQL backups weekly, **up to 7 days of data loss is accepted** for the pilot. This replaces the 24 hours above; recovery within 4 hours is unchanged. To revisit before real residents' data is relied on.

* Whether **consultation audio** and **candidate or people photo submissions** go in the same private bucket. The answer covers "users' photos" only; they stay on the local folder until decided.
* The budget ceiling, and current Google prices (not checked).
* Retention periods for files and how long backups may keep erased files (counsel, S-262).

# Video pipeline (S-260)

Parked by the owner, 2026-12-08. **2026-12-14, lead-decided under the owner's delegation (WAVE8_DECISIONS.md, D3):** serving, captions and limits may be built behind a switch that is off by default; the release stays parked. The points below are the record of 2026-12-08.

* **Why:** video upload in the first release was deferred (S-246) and object storage is for users' photos only, with no media files (S-257). Video stays as links to approved hosts.
* **What exists:** the queue, the off-by-default transcoder switch and the ffmpeg command lines (`MEDIA_STORAGE.md` section 16). They have never run on a real encoder, and renditions are not served to members.
* **What stays untouched:** no ffmpeg is downloaded, no duration limits or serving routes are added.
* **To restart:** the owner decides that video upload is wanted, chooses managed or own transcoding, and sets a cost cap. Then S-257 needs a public bucket and CDN, and an approved ffmpeg path is needed for a real encode test.

# Readiness review (S-277)

**2026-12-14, lead-decided under the owner's delegation (WAVE8_DECISIONS.md, D6 to D9):** recovery targets are 5 minutes of loss and 1 hour to recover; the load target is D7; a replica more than 5 s behind or stopped is not read; mounted secret files are the secrets mechanism for the pilot. Who signs is still the owner's choice.

Owner's answers, 2026-12-08. The review is not signed and the exit checklist ([EXIT_CHECKLIST.md](EXIT_CHECKLIST.md)) still has rows that are not met.

| Question | Decision |
|---|---|
| Recovery targets | Decide later. The proposal (lose under 5 minutes, recover in under 1 hour) stays unconfirmed. |
| Public issue lists read from a replica that lags a takedown | **Acceptable.** A takedown may still show for a few seconds on those reads. No replica exists yet (S-268). |
| Load numbers | Decide later; they depend on the launch size. |

The review can only be signed once the not met rows are closed, including the SQLite to MySQL cutover, object storage, the load test and a rollback rehearsal.
