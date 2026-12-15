# SIMULATED break-glass drill record

**SIMULATED. Not a drill of a real key service.** Run against the local fake key service (`server/civic/providers/mock/kmsServer.ts`) with SYNTHETIC data. It shows that the code paths work; it does not satisfy the real drill that S-174 still needs (a real key service, the owner's cloud account, the real role). No approval, signature or real key is recorded here.

- Run at: 2026-12-15T13:39:59.384Z
- Command: `npx tsx server/civic/providers/tools/keyDrill.ts breakglass`
- Result: all steps passed (13 of 13)

| # | Step | Result | Detail |
|---|---|---|---|
| 1 | a non-admin cannot request | pass | refused: only an admin can request break-glass |
| 2 | a request without a written reason is refused | pass | refused: a written reason (at least 10 characters) is required |
| 3 | an admin requests with a written reason | pass | request pending |
| 4 | the requester cannot approve their own request | pass | refused: the requester cannot approve their own break-glass request |
| 5 | one approval is not enough | pass | 1 of 2, not ready |
| 6 | the same admin cannot approve twice | pass | refused: this admin already approved |
| 7 | using it before the second approval is refused | pass | refused: break-glass is not usable: request is pending |
| 8 | a second, different admin approves: now usable | pass | 2 of 2, ready |
| 9 | export: the data key comes out wrapped under the RECOVERY key and can be unwrapped only through it | pass | bundle recovered a 32-byte key (zeroized at once); wrong binding refused |
| 10 | the grant is single use: a second export is refused | pass | refused: break-glass is not usable: request is used |
| 11 | a fresh grant used in place hands a transient key to the callback and zeroizes it afterwards | pass | key copy zeroized after use |
| 12 | an approved grant that is not used within its window expires | pass | refused: break-glass is not usable: request is expired |
| 13 | every step was audited, and no key material is in the audit trail | pass | 11 audit entries (keys.breakglass.request, keys.breakglass.approve, keys.breakglass.export, keys.breakglass.use) |

Signed off by: nobody (a simulated record has no sign-off).
