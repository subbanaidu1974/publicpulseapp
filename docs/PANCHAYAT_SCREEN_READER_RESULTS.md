# Panchayat section: screen-reader check, results so far (2026-12-23)

Steps are numbered as in `PANCHAYAT_SCREEN_READER_CHECKSHEET.md`. Two kinds of result, kept apart:

- **Person**: the owner listened with Windows Narrator and answered "It passed". No Narrator version, browser or notes were recorded.
- **Automated**: a browser test checked the names, roles and states the page gives a screen reader. **Nobody listened.** The owner asked on 2026-12-23 for these steps to be automated.

| Step | Screen | Kind | Result | What was checked, and what was not |
| --- | --- | --- | --- | --- |
| 1 | Landing page, from the top | Person | pass | |
| 2 | Headings and landmarks | Person | pass | |
| 3 | Level and election choice | Person | pass | |
| 4 | Districts list | Person | pass | |
| 5 | Mandals list and breadcrumb | Automated | pass after a fix | The current level was not marked; it now is. |
| 6 | Gram panchayat list | Automated | pass | Column and row headers, no empty cell. Unopposed units are marked; other units say nothing about it. |
| 7 | Search | Automated | pass | The match count is in a status region and focus stays in the search box. |
| 8 | Pager | Automated | pass after a fix | The new page number was not announced and the buttons did not name their page. |
| 9 | Comparison across cycles | Automated | pass | Each cycle carries its source and change note. |
| 10 | Party counts | Automated | pass after a fix | Alphabetical order and the not-stated count; a keyboard stop on the table had no name. |
| 11 | Constituency page | Automated | pass | A shared mandal says so once it is opened, not on its closed row. |
| 12 | Not loaded (Andhra Pradesh) | Automated | pass | The statement is there and there is no result table. |
| 13 | Telugu | Automated | partly | The page is marked Telugu and English notes are marked English. **The Telugu voice was not checked.** |
| 14 | Phone width | Automated | pass after a fix | 375 px with text at 200 percent (not browser zoom). The site header pushed the menu button off the screen; it now wraps. Wide tables scroll inside their own box. |

**Owner's decision (2026-12-23):** asked whether to mark S-218 done on these results, the owner answered "Mark done and deploy". The blank check sheet still says the story waits for a person; this decision replaces that for now. A person can still run steps 5 to 14 and the Telugu voice.

The automated checks are in `e2e/panchayat.spec.ts` (and the constituency and Telugu tests already there).
