# S-256: rehearsals of the SQLite to MySQL cutover on a copy of REAL data (2026-12-17)

Real data here means a restored copy of the preview server's own backup (set `civic-20261217T015434Z`, taken just before the 2026-12-17 deploy): about 112,000 rows, of which 89,650 are audit entries. It is a small preview site, not a production site with many residents. The copy lived on the owner's computer in a temporary folder and was deleted after the runs. MySQL was a throw-away local container; nothing touched the server.

| File | What it is |
| --- | --- |
| `FAILED-FIRST-RUN-2026-12-17.md` | First run: refused. 580 cached news rows had a link longer than the 500 characters the MySQL column holds (longest 1,317). The old rows predate the feed reader's rule that drops such links. |
| `REHEARSAL-1-2026-12-17.md` | Clean (every table same on both sides, 111,986 rows, window 12.76 s). Those 580 rows were first removed from the COPY by hand. |
| `REHEARSAL-2-2026-12-17.md` | Clean (same rows, window 14.28 s), using the new `prune-news` step of the kit (`--prune-news`) on a fresh copy. |
| `REHEARSAL-3-2026-12-23.md` | Clean: 181,658 rows, window 11.21 s, `--prune-news`, on a fresh backup, run on the server (the data did not leave it). Signed by the data owner, 2026-12-23. |
| `REHEARSAL-4-2026-12-23.md` | Clean: 188,282 rows, window 14.42 s, `--prune-news`, on a fresh backup, run on the server. Signed by the data owner, 2026-12-23. |

What was fixed: the plan now lists any value that does not fit its MySQL column (before copying), `npm run cutover -- prune-news --yes` removes the over-long news rows from the SQLite source, and `rehearse --prune-news` does the same on the copy (E2E-714).

What these are not: rehearsals 1 and 2 are not signed; 3 and 4 are, which gives the two signed rehearsals the runbook asks for. They are not the cutover, and a window of seconds is for this small copy only. Before a real cutover the owner must decide whether to remove the 580 old news rows from the live file (they are cached links; `prune-news --yes`), choose the window, and sign.
