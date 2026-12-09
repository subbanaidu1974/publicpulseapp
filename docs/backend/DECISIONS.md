# Backend decision record (S-246)

Owner's answers, 2026-12-08. This records choices only; nothing is provisioned or changed by it.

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

* Whether **consultation audio** and **candidate or people photo submissions** go in the same private bucket. The answer covers "users' photos" only; they stay on the local folder until decided.
* The budget ceiling, and current Google prices (not checked).
* Retention periods for files and how long backups may keep erased files (counsel, S-262).

# Video pipeline (S-260)

Parked by the owner, 2026-12-08. Nothing is built, run or deployed because of this record.

* **Why:** video upload in the first release was deferred (S-246) and object storage is for users' photos only, with no media files (S-257). Video stays as links to approved hosts.
* **What exists:** the queue, the off-by-default transcoder switch and the ffmpeg command lines (`MEDIA_STORAGE.md` section 16). They have never run on a real encoder, and renditions are not served to members.
* **What stays untouched:** no ffmpeg is downloaded, no duration limits or serving routes are added.
* **To restart:** the owner decides that video upload is wanted, chooses managed or own transcoding, and sets a cost cap. Then S-257 needs a public bucket and CDN, and an approved ffmpeg path is needed for a real encode test.

# Readiness review (S-277)

Owner's answers, 2026-12-08. The review is not signed and the exit checklist ([EXIT_CHECKLIST.md](EXIT_CHECKLIST.md)) still has rows that are not met.

| Question | Decision |
|---|---|
| Recovery targets | Decide later. The proposal (lose under 5 minutes, recover in under 1 hour) stays unconfirmed. |
| Public issue lists read from a replica that lags a takedown | **Acceptable.** A takedown may still show for a few seconds on those reads. No replica exists yet (S-268). |
| Load numbers | Decide later; they depend on the launch size. |

The review can only be signed once the not met rows are closed, including the SQLite to MySQL cutover, object storage, the load test and a rollback rehearsal.
