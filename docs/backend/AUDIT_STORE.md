# Audit store on MySQL (S-253)

**State: built and tested through the data layer; the running application does not use it yet.** `audit()` is called inside synchronous transactions across the server and keeps writing to the SQLite audit store. Switching is part of the cutover, after those callers are ported.

## Parts
| What | Where |
|---|---|
| Hash functions, shared by the old writer and the new one | `server/data/auditChain.ts` |
| Tables `audit_log`, `audit_anchors`, `audit_head` | `server/data/schema/audit.ts` |
| Append, verify, redact, adopt head, anchor ledger, public view | `server/data/repos/audit.ts` |
| Database users and grants | `server/data/grants.ts`, printed by `npx tsx scripts/audit-grants.ts <schema> [host]` |
| Tests (SQLite and MySQL 8.4) | `tests/backend/audit.repo.test.ts` |
| Throughput measurement | `scripts/audit-throughput.ts` |

## Users
| User | May | May not |
|---|---|---|
| application | `INSERT`, `SELECT` on `audit_log`; read and move the head; add and acknowledge anchors | change or delete any log row, alter or drop tables |
| redactor (erasure only) | the above reads and inserts, plus `UPDATE` of `actor`, `object`, `meta`, `redacted` | change `ts`, `action`, digests or hashes; delete |
| verifier | `SELECT` | write anything |

Redaction changes exactly what `redactAuditFor` changes today and records an `audit.redact` entry in the same transaction. This separate-user design needs counsel to confirm it.

What the grants do not stop: the application user must be able to update `audit_head`. Moving it back cannot rewrite a row (the next append collides on the sequence number) and `verify` reports the mismatch. A database administrator can still rewrite everything; the external anchor is what detects that, as before.

## Moving an existing log (cutover)
1. Stop writes. Run the audit migrations on the empty target.
2. Copy `audit_log` and `audit_anchors` with `copyTables`, and compare with `verifyTables`.
3. Call `AuditStore.adoptHead()`. It verifies the copied chain and sets the head; it refuses a broken or shortened chain.
4. Run `verify()` with the external anchors.

## Append throughput: a laptop measurement
2026-12-05, one developer laptop (Intel Core Ultra 9 275HX, Windows 11, Node 26.13.1), MySQL 8.4.13 in a local Docker container shared with other work at the time, 2000 appends per line. It says nothing about production hardware, and a second run would give different numbers.

| Target | Writers | Appends per second | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|---|
| SQLite file (WAL) | 1 | 567 | 0.9 | 1.5 | 2.5 |
| SQLite file (WAL) | 16 | 610 | 15.3 | 21.3 | 479.0 |
| MySQL, pool of 4 | 1 | 100 | 7.7 | 12.8 | 37.5 |
| MySQL, pool of 4 | 16 | 153 | 98.1 | 140.6 | 222.2 |

Appends are serialised on the chain head, so more writers add waiting time rather than rate. Each MySQL append is several round trips (lock, insert, head update, commit); on this machine the network path through Docker is a large part of it. Before cutover, measure on the real database against the real audit write rate. If it is too low, the append can be reduced to fewer round trips (for example a stored procedure), without changing the chain.
