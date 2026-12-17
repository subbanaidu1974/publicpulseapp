# Cutover rehearsal report (copy of a data folder)

- Made at: 2026-12-17T02:24:53.195Z
- Data: a restored COPY of the preview server backup civic-20261217T015434Z, on the owner's computer (deleted after the run)
- Result: NOT CLEAN: read the steps and tables below
- Rows copied: 0
- Read-only window (window on to window off): 0.91 s
- SQLite files unchanged by the run, verify and back: yes

## Steps

| step | exit | time | note |
| --- | ---: | ---: | --- |
| prepare | 0 | 3.17 s |  |
| plan | 0 | 0.64 s |  |
| window on | 0 | 0.00 s |  |
| run | 2 | 0.91 s |  |
| back (rollback before the switch: window off) | 0 | 0.00 s | the application never moved, so there is nothing to restore; `cutover back` after a switch is rehearsed by tests/backend/rollback.test.ts |

## Tables (row counts and checksums)

| store | table | rows (source) | rows (target) | checksum (source) | checksum (target) | same |
| --- | --- | ---: | ---: | --- | --- | --- |

## Signature

Data owner (name): 

Signature: 

Date: 

Left empty on purpose: only the data owner signs a rehearsal, and only a rehearsal on a copy of real data counts.
