# Backend decision record (S-246)

Owner's answers, 2026-12-08. This records choices only; nothing is provisioned or changed by it.

| Question | Decision | Revisit |
|---|---|---|
| Where the database runs | **Stays on the VPS for now.** Plan the move to an Indian region for launch. | Before launch |
| Provider for the Indian region | Not chosen | Before launch |
| Managed or self-run MySQL | Not chosen for the Indian region | Before launch |
| Monthly budget ceiling | Deferred by the owner | Before anything paid is provisioned |
| Redis cache | Deferred by the owner. None is added meanwhile. | After a load test (S-268, S-271) |
| Video upload in the first release | Deferred by the owner. Video stays as links meanwhile. | Before S-260 goes further |

## What this means now

* The app on the VPS still uses SQLite. This decision does not install MySQL there or switch the app over (S-256).
* The VPS site is staging: **no real resident data on it** (`docs/DEPLOY_IONOS.md`). So the move to an Indian region has to be finished before the first real resident's data is collected, not after launch.
* The move needs time ahead of launch: choose the provider, provision, rehearse the cutover (S-256) and run a restore drill (S-273).
* Server location and any cross-border copy of backups remain counsel items.
* Object storage (S-257) is a separate decision and is still open.
