# Panchayat permission requests: before sending, reply log, what to do with replies (S-204)

> **Telangana terms, read 2026-12-23 in an archived copy, approved by the owner the same day** (register key `tsec-website`). Source: the copyright policy at `https://tsec.gov.in/policies.do`, snapshot of 9 March 2026: <http://web.archive.org/web/20260309150748/https://tsec.gov.in/policies.do>. In short: material on the site may be reproduced free of charge; it must be accurate and not used in a derogatory or misleading way; the source must be prominently acknowledged; material identified as a third party’s copyright is excluded and needs that holder’s permission. The policy says nothing about commercial use. Not read: the Terms & Conditions and Disclaimer pages (the archived copy did not load) and the live page. No terms for AP.

## Before sending
- [ ] Read each Commission's own terms of use first (sec.ap.gov.in, tsec.gov.in; our tools could not open them). If they clearly allow reuse with credit, no letter is needed: record the terms line instead
- [ ] Every `____` filled; addresses taken from the Commission's website
- [ ] Counsel has read the letter (advised, not yet done)
- [ ] Ask the Commission, not a hosting agency, for permission
- [ ] Decide after how many weeks without a reply to ask counsel about the Right to Information route
- [ ] No data attached; nothing described as decided

## Reply log

| Date | State | Route (terms read, letter, RTI) | Summary | File kept at |
|---|---|---|---|---|
| 2026-12-23 | AP | letter, by e-mail to sec-ap@nic.in (owner approved; sent from the owner mailbox) | Asked permission to reuse 2013, 2014 and 2021 results, the files and a credit line. No reply yet; follow up 2027-01-05. | owner Gmail, Sent |
| 2026-12-23 | TG | terms read (archived copy) | Reuse free with credit; approved by owner | link above |

## When permission or files arrive
1. Keep the reply or a copy of the terms with its date.
2. Register the licence in `data/reference/licences.json` with that evidence.
3. Put the result file in `data/panchayat-intake/` and follow its README: `--hash`, fill `approval.json`, then `--dry-run`, which also prints how many gram panchayats match the directory.
4. A column mapping is written once the real file has been seen (`docs/PANCHAYAT_DATA.md`).
5. A refusal or silence: nothing is loaded.
