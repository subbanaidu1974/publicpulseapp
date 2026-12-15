# SIMULATED key rotation drill record

**SIMULATED. Not a drill of a real key service.** Run against the local fake key service (`server/civic/providers/mock/kmsServer.ts`) with SYNTHETIC data. It shows that the code paths work; it does not satisfy the real drill that S-174 still needs (a real key service, the owner's cloud account, the real role). No approval, signature or real key is recorded here.

- Run at: 2026-12-15T13:39:58.160Z
- Command: `npx tsx server/civic/providers/tools/keyDrill.ts rotation`
- Result: all steps passed (8 of 8)

| # | Step | Result | Detail |
|---|---|---|---|
| 1 | provision the keys and write synthetic rows under version 1 | pass | 3 synthetic rows written, current version 1 |
| 2 | rotate: a new version becomes the write version, the old one stays readable (dual read) | pass | version 2 is current; versions 2,1 readable; every old row still decrypts; new writes use version 2 |
| 3 | migrate: re-hash and re-encrypt the synthetic rows under version 2; nothing is left stale | pass | 0 stale rows |
| 4 | the key service is down during a second rotation: the rotation fails whole, nothing is half-written | pass | refused: provider answered HTTP 500 |
| 5 | after that failure the provider still serves the same current version | pass | current version still 2 |
| 6 | retire version 1: old ciphertext is no longer readable, the current version cannot be retired | pass | version 1 retired; retiring the current version refused |
| 7 | restart: a cold provider on the same key service and registry reproduces the hashes and reads the new rows | pass | hashes and rows identical after a cold restart |
| 8 | the key service never saw anything but wrap and unwrap of keys (no synthetic subject text reached it) | pass | 33 wraps, 32 unwraps, 0 data values sent |

Signed off by: nobody (a simulated record has no sign-off).
