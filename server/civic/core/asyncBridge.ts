import { SqliteDb, type Db } from "../../data";
import { observeDb } from "../../data/observe";
import { activeAuditDb, migrate } from "./index";
import { getStore } from "./stores";
import { switchedDb } from "./switchedStores";

/**
 * The bridge between the legacy synchronous civic code and the async data layer (S-250). It is the ONE place outside the legacy files that is
 * allowed to touch the synchronous store handle (tests/backend/syncDbGuard.test.ts exempts it).
 *
 * `identityDb()` is an async `Db` over the SAME node:sqlite connection the legacy code uses, so a store that is half converted still has one
 * connection, one transaction state and one place the data lives. A store switched at start-up (storeSwitch.ts) is answered by its MySQL handle
 * instead, here and nowhere else, so nothing may read or write these stores except through the three functions below.
 *
 * Rule for code using this inside a transaction: do not await real I/O (network, disk, timers) between statements; legacy synchronous code
 * on the same connection could otherwise run in the middle of the transaction.
 */
let cached: { handle: unknown; db: Db } | null = null;
let cachedIssues: { handle: unknown; db: Db } | null = null;
let cachedSurvey: { handle: unknown; db: Db } | null = null;
export function identityDb(): Db {
  const moved = switchedDb("identity");
  if (moved) return moved;
  migrate(); // idempotent and cheap once applied; creates the store the first time
  const handle = getStore("identity");
  if (!cached || cached.handle !== handle) cached = { handle, db: observeDb(new SqliteDb(handle, false), { store: "identity" }) };
  return cached.db;
}

/** The same bridge for the ISSUES store (S-251): an async `Db` over the connection the legacy issues code uses. It is a separate connection from the identity one, so a transaction never spans both. */
export function issuesDb(): Db {
  const moved = switchedDb("issues");
  if (moved) return moved;
  migrate();
  const handle = getStore("issues");
  if (!cachedIssues || cachedIssues.handle !== handle) cachedIssues = { handle, db: observeDb(new SqliteDb(handle, false), { store: "issues" }) };
  return cachedIssues.db;
}

let cachedAudit: { handle: unknown; db: Db } | null = null;
/** The same bridge for the AUDIT store. */
export function auditDb(): Db {
  const switched = activeAuditDb(); // after useAuditWriter every read of the log goes where the writes go (S-253)
  if (switched) return switched;
  migrate();
  const handle = getStore("audit");
  if (!cachedAudit || cachedAudit.handle !== handle) cachedAudit = { handle, db: observeDb(new SqliteDb(handle, false), { store: "audit" }) };
  return cachedAudit.db;
}

/** The bridge of a store other than identity, by name. */
export function otherStoreDb(store: "issues" | "survey" | "audit"): Db { return store === "issues" ? issuesDb() : store === "survey" ? surveyDb() : auditDb(); }

/** The same bridge for the SURVEY store: an async `Db` over the connection the legacy survey code uses. Used so far only for read-only counts (admin responses screen). */
export function surveyDb(): Db {
  const moved = switchedDb("survey");
  if (moved) return moved;
  migrate();
  const handle = getStore("survey");
  if (!cachedSurvey || cachedSurvey.handle !== handle) cachedSurvey = { handle, db: observeDb(new SqliteDb(handle, false), { store: "survey" }) };
  return cachedSurvey.db;
}
