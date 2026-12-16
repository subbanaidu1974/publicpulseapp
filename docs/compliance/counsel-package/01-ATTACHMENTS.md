# Attachment list and honest status of each (read before sending)

**Status: DRAFT. NOT SENT.** Nothing in this folder has been sent to counsel or to anyone else. Refreshed 2026-12-16 against repository commit `a497fe5` (wave 10, S-170). No counsel has seen, reviewed or approved any of it.

Everything is copied unchanged from the repository at the commit above. A test (`tests/compliance/counsel-package.test.ts`) fails when an attachment differs from its source file; to refresh, copy the source over the attachment and update the commit id. Remove any file you do not want counsel to see.

| File | What it is | Status as written in the file |
|---|---|---|
| `../COUNSEL_ENGAGEMENT_BRIEF.md` (fill the blanks first) | Facts, ordered questions, selection criteria, grievance officer steps | Draft; fields marked `____` still empty: entity name and type, funder, timeline |
| `attachments/COUNSEL_PACK.md` | The actual numbered questions, each legal statement marked [VERIFY WITH COUNSEL]. Section (g) holds the questions opened in waves 5 to 8 (H1 to H8: media and audio retention, where personal files are held, the news-report facts licence, backups that still hold erased files, email accounts, the mail vendor as a processor, the video switch, the grievance wording). Section (h) says what is actually running today and asks H9 to H11: the public preview server, what the notices leave out, and backup copies on the owner's computer | Draft by engineering, not a lawyer |
| `attachments/ARTEFACT_TEXT.md` | Exact English and Telugu text of every user-facing notice and consent | Draft; Telugu is machine-assisted, not reviewed by a linguist |
| `attachments/artefacts.json` | Index of the artefacts and their versions | Machine index |
| `attachments/RETENTION.md` | Proposed retention periods and deletion triggers | Draft; rows marked [VERIFY] |
| `attachments/BREACH_RUNBOOK.md` | Breach notification runbook | Draft; timelines are placeholders to confirm |
| `attachments/INCIDENT_AND_VDP.md` | CERT-In, disclosure and bug-bounty procedure | Draft |
| `attachments/GRIEVANCE_OFFICER_ROLE.md` | Role description and checklist | Draft; nobody appointed |
| `attachments/THREAT_MODEL.md` | What the code does today and what is only planned | Draft; not yet red-teamed |
| `attachments/DESIGN_2028_sections_3.1_3.8-3.10.md` | Identity and trust tiers, threat model, inclusion, compliance checklist | Design document extract |

## Known weaknesses to tell counsel, so the package does not overstate

* No SMS, number intelligence or key management vendor is contracted; those are verified against simulators only.
* The files here carry the placeholder `grievance@example.invalid`. On the preview server the owner has set a named grievance officer and a personal mailbox; counsel has not confirmed the appointment, no test complaint has been answered, and no DPO exists.
* Email sign-up is live on the preview server and sends real mail through a free Brevo account (first sends 2026-12-16). Media uploads and the video switch exist in the build.
* The sign-up notice and privacy page do not mention e-mail addresses, the mail provider, the server's location or backup copies (H10).
* No notice text, English or Telugu, has been reviewed by anyone qualified.
* Legal statements in the drafts are from memory or public pages and are unverified, except the CERT-In directions of 28 April 2022.

See `02-WHEN-THE-MEMO-ARRIVES.md` for what to do when a written answer comes back.

## Before you send: checklist

- [ ] Fill every `____` in `../COUNSEL_ENGAGEMENT_BRIEF.md` and in `00-COVER-EMAIL.md`
- [ ] Choose counsel and check their conflict statement is requested (it is in the cover email)
- [ ] Decide which email address the entity sends from
- [ ] Attach the files above, as a single zip if the firm prefers
