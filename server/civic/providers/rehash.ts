/**
 * Key rotation helpers: DUAL-READ / SINGLE-WRITE migration for keyed hashes and pseudonyms (S-64).
 *
 * A keyed hash (persons.phone_hash = hmac("phone", e164), the reporter pseudonyms in the issues store, issue_links.link_key) changes
 * value when its key rotates, so a rotation is a data migration, not just a new key:
 *
 *   1. provider.rotate("phone")        new version is the WRITE version; the old one stays readable (hmacCandidates = [new, old]).
 *   2. dual-read                       lookups use `WHERE phone_hash IN (<candidates>)` (phoneHashCandidates below) so nobody is locked out.
 *   3. rehashTable(PHONE_REHASH, {dryRun:true})  report only, then {dryRun:false}: decrypts the stored phone, writes the NEW hash (and
 *      re-encrypts the ciphertext under the new version). Resumable and idempotent: staleness is computed from the data, not from progress state.
 *   4. rehashPseudonyms(...)           same for reporter/actor pseudonyms (issues store) and issue_links (identity store).
 *   5. a dry run reporting stale == 0  ->  provider.retire(purpose, oldVersion).
 *
 * Offline path (no code change in the identity lookups): stop writers, rotate, run step 3/4 in non-dry mode, start. Online path: adopt
 * `hashCandidates` in the identity lookups first (that wiring belongs to the identity module; see docs/PROVIDERS.md).
 * Rows whose clear source is gone (phone_purged_at: phone_enc is NULL) cannot be rehashed; they are reported as `unrecoverable` and keep
 * their old hash, so retire the old version only once that number is understood.
 * Ephemeral keyed values (OTPs, rate counters, PIN failure counters, sessions) are cleared instead of migrated: `clearEphemeral`.
 */
import { getKeys, type StoreName } from "../core";
import { identityDb, otherStoreDb } from "../core/asyncBridge";
import type { Db } from "../../data";
import { countLexiconReviewer, countPseudonym, countRows, emptyTable, hashPage, issueLinkRows, replaceHash, replaceIssueLink, replaceLexiconReviewer, replacePseudonym, staffIds } from "../../data/repos/providers";
import { isKeyProviderV2, type KeyProviderV2 } from "./keys";

export interface RehashSpec {
  name: string; store: StoreName; table: string;
  hashCol: string; encCol: string; hashPurpose: string; encPurpose: string;
  /** Unique text column the table is walked by (default "id"). */
  keyCol?: string;
  /** Extra SQL predicate (no user input). */
  where?: string;
}
export const PHONE_REHASH: RehashSpec = { name: "persons.phone_hash", store: "identity", table: "persons", hashCol: "phone_hash", encCol: "phone_enc", hashPurpose: "phone", encPurpose: "phone" };
/** (S-165) Email identities share the "phone" contact-identifier key; the stored value is "email:<address>" so a rehash recomputes the same hash. */
export const EMAIL_REHASH: RehashSpec = { name: "persons.email_hash", store: "identity", table: "persons", hashCol: "email_hash", encCol: "email_enc", hashPurpose: "phone", encPurpose: "phone" };

export interface RehashReport {
  name: string; dryRun: boolean; currentVersion: number; scanned: number; alreadyCurrent: number;
  /** Stored hash differs from the current-version hash. */
  stale: number; fromOldVersion: number; fromUnknown: number;
  /** Ciphertext not under the current key version. */
  encStale: number;
  /** No clear source (purged / undecryptable): cannot be recomputed. */
  unrecoverable: number; skippedNull: number; updated: number;
}

const ctVersion = (ct: string): number => { const m = /^v2\.(\d+)\./.exec(ct); return m ? Number(m[1]) : 0; };

const storeDb = (s: StoreName): Db => (s === "identity" ? identityDb() : otherStoreDb(s));

function v2(): KeyProviderV2 {
  const k = getKeys();
  if (!isKeyProviderV2(k)) throw new Error("rehash needs a KeyProvider v2 (rotation is not available with the dev provider)");
  return k;
}

/** Hashes of `value` to match while a rehash is in flight: current first. Works with any provider (a v1 provider yields one candidate). */
export function hashCandidates(purpose: string, value: string): string[] {
  const k = getKeys();
  return isKeyProviderV2(k) ? k.hmacCandidates(purpose, value) : [k.hmac(purpose, value)];
}
export const phoneHashCandidates = (e164: string): string[] => hashCandidates("phone", e164);

/** Recompute one keyed-hash column from its encrypted source. dryRun (default) changes nothing. */
export async function rehashTable(spec: RehashSpec, o: { dryRun?: boolean; batch?: number; reencrypt?: boolean } = {}): Promise<RehashReport> {
  const p = v2(), dryRun = o.dryRun !== false, batch = Math.max(1, o.batch ?? 500), reenc = o.reencrypt !== false;
  const cur = p.keyInfo(spec.hashPurpose).version, encCur = p.keyInfo(spec.encPurpose).version;
  const rep: RehashReport = { name: spec.name, dryRun, currentVersion: cur, scanned: 0, alreadyCurrent: 0, stale: 0, fromOldVersion: 0, fromUnknown: 0, encStale: 0, unrecoverable: 0, skippedNull: 0, updated: 0 };
  const db = storeDb(spec.store);
  const t = { table: spec.table, key: spec.keyCol ?? "id", hash: spec.hashCol, enc: spec.encCol, where: spec.where };
  let after = "";
  for (;;) {
    const rows = await hashPage(db, t, after, batch);
    if (!rows.length) break;
    const writes: { key: string; oldEnc: string; hash: string; enc: string }[] = [];
    for (const r of rows) {
      after = r.k; rep.scanned++;
      if (r.h == null) { rep.skippedNull++; continue; }
      if (r.e == null) { rep.unrecoverable++; continue; }
      let clear: string;
      try { clear = p.decrypt(spec.encPurpose, r.e); } catch { rep.unrecoverable++; continue; }
      const cands = p.hmacCandidates(spec.hashPurpose, clear);
      const encOld = ctVersion(r.e) !== encCur;
      if (encOld) rep.encStale++;
      if (r.h === cands[0]) { rep.alreadyCurrent++; if (!(encOld && reenc)) continue; }
      else { rep.stale++; if (cands.includes(r.h)) rep.fromOldVersion++; else rep.fromUnknown++; }
      writes.push({ key: r.k, oldEnc: r.e, hash: cands[0], enc: reenc && encOld ? p.encrypt(spec.encPurpose, clear) : r.e });
    }
    if (!dryRun && writes.length) {
      rep.updated += await db.tx(async (x) => { let n = 0; for (const w of writes) n += await replaceHash(x, t, w.key, w.oldEnc, w.hash, w.enc); return n; });
    }
  }
  return rep;
}

// --- pseudonyms ------------------------------------------------------------------------------------------------------------------

export interface PseudonymRehashReport { dryRun: boolean; linksScanned: number; staleLinkKeys: number; stalePseudonymRows: number; actorsScanned: number; updatedRows: number; unreadableLinks: number }

/** Issues-store columns holding a per-issue reporter pseudonym, keyed by the issue id column. */
const REPORTER_COLS: { table: string; col: string; issueCol: string }[] = [
  { table: "issue", col: "reporter_id", issueCol: "id" }, { table: "issue_me_too", col: "person_id", issueCol: "issue_id" },
  { table: "issue_sample", col: "person_id", issueCol: "issue_id" }, { table: "issue_appeal", col: "person_id", issueCol: "issue_id" },
];

/**
 * Re-key the reporter / media / actor pseudonyms in the ISSUES store and the issue_links ledger in the IDENTITY store after rotating
 * "reporter-pseudonym", "actor-pseudonym" and/or "issue-link". Issues store first, then the link row, so a crash in between is repaired by a re-run.
 */
export async function rehashPseudonyms(o: { dryRun?: boolean } = {}): Promise<PseudonymRehashReport> {
  const p = v2(), dryRun = o.dryRun !== false;
  const rep: PseudonymRehashReport = { dryRun, linksScanned: 0, staleLinkKeys: 0, stalePseudonymRows: 0, actorsScanned: 0, updatedRows: 0, unreadableLinks: 0 };
  const idb = identityDb(), sdb = otherStoreDb("issues");
  const olderOf = (purpose: string) => p.activeVersions(purpose).slice(1);
  const rp = olderOf("reporter-pseudonym"), ap = olderOf("actor-pseudonym");

  for (const l of await issueLinkRows(idb)) {
    rep.linksScanned++;
    let ref: string;
    try { ref = (JSON.parse(p.decrypt("issue-link", l.ref_enc)) as { ref: string }).ref; } catch { rep.unreadableLinks++; continue; }
    const curKey = p.hmac("issue-link", `${l.person_id}|${l.kind}|${ref}`);
    // 1. issues-store pseudonyms for this (object, person)
    const object = l.kind === "issue" ? `issue:${ref}:${l.person_id}` : `media:${ref}:${l.person_id}`;
    const newP = p.hmac("reporter-pseudonym", object);
    for (const oldP of rp.map((v) => p.hmacVersioned("reporter-pseudonym", object, v))) {
      const targets = l.kind === "issue" ? REPORTER_COLS : [{ table: "issue_media", col: "owner_id", issueCol: "id" }];
      for (const t of targets) {
        const of = { col: t.issueCol, id: ref };
        rep.stalePseudonymRows += await countPseudonym(sdb, t.table, t.col, oldP, of);
        if (!dryRun) rep.updatedRows += await replacePseudonym(sdb, t.table, t.col, oldP, newP, of);
      }
    }
    // 2. the link row itself (keyed link_key + ciphertext under the current versions)
    const staleKey = l.link_key !== curKey, staleEnc = /^v2\.(\d+)\./.exec(l.ref_enc)?.[1] !== String(p.keyInfo("issue-link").version);
    if (staleKey || staleEnc) {
      if (staleKey) rep.staleLinkKeys++;
      if (!dryRun) rep.updatedRows += await replaceIssueLink(idb, l.person_id, l.link_key, curKey, p.encrypt("issue-link", JSON.stringify({ kind: l.kind, ref })));
    }
  }

  // actor pseudonyms (staff): moderation, rebuttals, lexicon proposals
  if (ap.length) {
    for (const person of await staffIds(idb)) {
      rep.actorsScanned++;
      const newA = p.hmac("actor-pseudonym", person);
      for (const v of ap) {
        const oldA = p.hmacVersioned("actor-pseudonym", person, v);
        const cols = [["officer_rebuttal", "author_id"], ["moderation_action", "actor_id"], ["lexicon_change", "proposer_id"]] as const;
        for (const [table, col] of cols) {
          rep.stalePseudonymRows += await countPseudonym(sdb, table, col, oldA);
          if (!dryRun) rep.updatedRows += await replacePseudonym(sdb, table, col, oldA, newA);
        }
        rep.stalePseudonymRows += await countLexiconReviewer(sdb, oldA);
        if (!dryRun) rep.updatedRows += await replaceLexiconReviewer(sdb, oldA, newA);
      }
    }
  }
  return rep;
}

// --- ephemeral keyed values -----------------------------------------------------------------------------------------------------

const EPHEMERAL: Record<string, { store: StoreName; table: string }[]> = {
  otp: [{ store: "identity", table: "otps" }], rate: [{ store: "identity", table: "rate_events" }],
  pinsrc: [{ store: "identity", table: "pin_failures" }], session: [{ store: "identity", table: "sessions" }],
};
/** Purposes whose keyed values are short-lived: after a rotation they are cleared (users re-request a code / sign in again), not migrated. */
export async function clearEphemeral(purpose: string, o: { dryRun?: boolean } = {}): Promise<{ purpose: string; dryRun: boolean; table: string; rows: number }[]> {
  const dryRun = o.dryRun !== false;
  const out: { purpose: string; dryRun: boolean; table: string; rows: number }[] = [];
  for (const t of EPHEMERAL[purpose] ?? []) {
    const db = storeDb(t.store);
    const rows = await countRows(db, t.table);
    if (!dryRun) await emptyTable(db, t.table);
    out.push({ purpose, dryRun, table: t.table, rows });
  }
  return out;
}
