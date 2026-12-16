# When the counsel memo arrives (procedure; DRAFT, NOT SENT, nothing here has been approved)

This is a checklist for the day a written answer exists. Today no memo exists, no counsel is chosen and nothing has been sent. Do not write any text as if counsel had approved it before a signed review note is on file.

## 1. File the memo and the review notes
* Put counsel's signed memo and a signed review note per artefact (name, date, version, hash of the reviewed text) under `docs/compliance/signoffs/` (the folder is created when the first real note arrives). Never invent a name, date or signature.

## 2. Where the approved text goes
| Approved item | Goes into | Then |
|---|---|---|
| English and Telugu consent notices (sign-up, household invite, minor dependent) | `server/civic/households/notices/*.v1.json` as a NEW version file (v2); never edit v1 in place, consents record the version | add it to `NOTICES` in `server/civic/households/routes.ts`; change the `status` field only to what the review note says |
| Privacy, terms, who-sees-what pages | `src/i18n/content.ts` (`PRIVACY`, `TERMS`, `WHO_SEES`) and `reviewStatus` | Telugu goes in only from a named native legal-language reviewer |
| Grievance officer or DPO | the settings `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `GRIEVANCE_OFFICER_ADDRESS` (never into code); then turn on `GRIEVANCE_CONTACT_STRICT=1` | owner action, with a mailbox someone watches |
| Retention periods | `docs/RETENTION.md` and `data/civic/retention-policy.json` | engineering change, own review |
| Breach and CERT-In timelines | `docs/BREACH_RUNBOOK.md`, `docs/compliance/INCIDENT_AND_VDP.md` | |

## 3. Regenerate and run
1. `npx tsx scripts/gen-compliance-text.ts` (rewrites `docs/compliance/ARTEFACT_TEXT.md`), then copy the changed sources over `counsel-package/attachments/`.
2. Run: `npx vitest run tests/compliance tests/civic/households.test.ts tests/gate`, and the browser tests `e2e/privacy.spec.ts` and `e2e/civic-signup.spec.ts`.
3. Note that `tests/compliance/artefacts.test.ts` still expects DRAFT; when counsel's text is really approved, a person changes that test deliberately with the review note beside it.

## 4. Gate rows this supports
Rows 13 to 16 of `docs/RELEASE_GATE.md` (see `docs/gate/13` to `docs/gate/16`). The memo and notes are evidence for those rows; this repository does not tick them. The gate stays 0 of 18 until a human attaches real evidence and fills the owner and date.
