# Panchayat permission requests: before sending, reply log, what to do with replies (S-204)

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
| ____ | AP | ____ | ____ | ____ |
| ____ | TG | ____ | ____ | ____ |

## When permission or files arrive
1. Keep the reply or a copy of the terms with its date.
2. Register the licence in `data/reference/licences.json` with that evidence.
3. Put the result file in `data/panchayat-intake/` and follow its README: `--hash`, fill `approval.json`, then `--dry-run`, which also prints how many gram panchayats match the directory.
4. A column mapping is written once the real file has been seen (`docs/PANCHAYAT_DATA.md`).
5. A refusal or silence: nothing is loaded.
