# Wave 10 decisions (lead, under the owner's instruction of 2026-12-16 to decide development choices)

Engineering choices only. Nothing here was reviewed by the owner or counsel, and nothing here spends money, creates an account, downloads software, signs or sends anything. No new switch is on by default.

| # | Story | Choice | Why | How to undo |
|---|---|---|---|---|
| D1 | S-273 | Backup sets carry photo and recording files only with `--with-files` / `BACKUP_WITH_FILES=1`, media only with `BACKUP_MEDIA=1`. The example cron line turns files on. | New switches stay off. | Unset them. |
| D2 | S-273 | The server script refuses success for a set made with the public development key. | Such a set is not confidential. | `BACKUP_ALLOW_DEV_KEY=1`. |
| D3 | S-273 | The repo pull script never deletes old sets. | Safer; old sets are removed by hand. | Change `deploy/backup/pull-backup.mjs`. |
| D4 | S-273 | The photo and media-store folders are set inside the saved volume in the `Dockerfile`. | Files there were lost when the container was replaced. | Revert the `ENV` lines. |
| D5 | S-258 | Location and camera boxes in MP4 and QuickTime uploads are blanked; a malformed file is refused. | Uploaded video can reveal where someone was. | Revert commit `0503b27`. |
| D6 | S-270 | With video serving on, the v2 list gives signed video, poster, manifest and caption addresses. | The list was unusable without them. | Revert commit `302e94d`. |
| D7 | S-179 | Optional `CIVIC_MAIL_CODE_RESERVE` keeps part of the daily mail limit for codes. Off by default. | Notifications could use up the codes' share. | Unset it, or revert `b110819`. |
| D8 | S-176 | A polling-station import requires `--source` and `--as-of`. | A guessed source or date would be invented provenance. | Revert `c5cc38c`. |
| D9 | S-218 | Focus moves to the results after panchayat navigation. | The pressed button disappears, so focus was lost. | Revert `cca5c32`. |
| D10 | S-182 | The invitation tool refuses the public development key and files inside git. | A wrong key turns every invitee away; the list is personal data. | `--allow-dev-key` for local tries. |

## Open for the owner

* The sign-up notice and privacy page name only the mobile number. E-mail sign-up is live on the preview server and sends real mail, and neither page mentions the address, the mail vendor, the server location or the backup copies (counsel question H10). No legal text was changed.
* The preview server is public, accepts e-mail sign-up and shows publishers' content without their permission (counsel question H9).
