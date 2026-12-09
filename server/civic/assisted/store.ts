/**
 * Assisted participation tables (S-49), in the ISSUES store. No assisted-person identifier exists anywhere: the person is never named, has no
 * phone or id here, and the only handle they hold is a paper receipt code of which only a keyed hash is stored.
 * Assistants, coordinators, reviewers and admins appear only as keyed actor pseudonyms (server/civic/core/pseudonyms.ts), like moderators.
 */
import { registerMigration, registerStoreErasureHookAsync } from "../core";
import { IssueErasure } from "../../data/repos/issueErasure";
import "../issues/service"; // the `issue` table (and its channel column) must be migrated first

registerMigration("assisted_001", `
CREATE TABLE IF NOT EXISTS assist_pair (
  id TEXT PRIMARY KEY, village_lgd TEXT NOT NULL, label TEXT,
  member_a TEXT NOT NULL, member_b TEXT NOT NULL, formed_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', suspended_reason TEXT, suspended_by TEXT, suspended_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assist_pair_members ON assist_pair(member_a, member_b);
CREATE TABLE IF NOT EXISTS assisted_record (
  issue_id TEXT PRIMARY KEY, pair_id TEXT NOT NULL, village_lgd TEXT NOT NULL,
  consent_by_a TEXT NOT NULL, consent_by_b TEXT NOT NULL, consent_at TEXT NOT NULL,
  receipt_code_hash TEXT NOT NULL UNIQUE,
  recheck_state TEXT NOT NULL DEFAULT 'not_sampled', recheck_due TEXT, flagged INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assisted_record_pair ON assisted_record(pair_id, created_at);
CREATE INDEX IF NOT EXISTS assisted_record_queue ON assisted_record(recheck_state, recheck_due);
CREATE TABLE IF NOT EXISTS assist_recheck (
  id TEXT PRIMARY KEY, record_id TEXT NOT NULL UNIQUE, reviewer_id TEXT NOT NULL, outcome TEXT NOT NULL, note TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assisted_switch_request (
  id TEXT PRIMARY KEY, action TEXT NOT NULL, reason TEXT NOT NULL, requested_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_by TEXT, decided_at TEXT
);
`, "issues");

// Later controls reuse the dual-control request table: `target` names the pair, record or area an action applies to
// (actions: disable | enable | pair_reinstate | record_delete | village_suspend | village_resume).
registerMigration("assisted_002", `
ALTER TABLE assisted_switch_request ADD COLUMN target TEXT;
ALTER TABLE assist_pair ADD COLUMN reinstated_at TEXT;
`, "issues");


// Account erasure of an assistant, coordinator, reviewer or admin: their pseudonyms are blanked. A pair that loses a member is suspended
// (it can no longer authenticate as that pair anyway). Records, re-check outcomes and receipts stay: they hold no person.
registerStoreErasureHookAsync("issues", "assisted.pseudonyms", (subjects, db) => new IssueErasure(db).assistedPseudonyms(subjects));
