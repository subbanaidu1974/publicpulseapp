/**
 * Keyed pseudonyms: how the issues store refers to people without holding a persons.id (S-74, docs/STORES.md).
 *
 *   reporterPseudonym(issueId, personId)   HMAC under purpose "reporter-pseudonym". One value per (issue, person): the reporter, a me-too
 *                                          supporter, a sampled neighbour and an appellant of the SAME issue share it (so uniqueness and
 *                                          "is this the reporter" checks work), but nothing links two issues of one person in the issues store.
 *   mediaOwnerPseudonym(mediaId, personId) same purpose, per upload (an upload exists before its issue does).
 *   actorPseudonym(personId)               HMAC under "actor-pseudonym": stable per staff member so moderation/lexicon accountability and
 *                                          dual control (proposer != reviewer) keep working without a person id.
 *   ivrPseudonym(personId)                 matches IVR call state rows to a person for erasure.
 *
 * The identity store keeps the way back only as `issue_links`: a keyed link_key plus the object reference ENCRYPTED, so it can answer
 * "which issues am I behind" (my issues, erasure, neighbour sampling) but its values never equal anything in the issues database.
 */
import { getDb, getKeys } from "./index";
import { identityDb } from "./asyncBridge";
import { IdentityStore } from "../../data/repos/identity";
import type { Db } from "../../data";

const PURPOSE = "reporter-pseudonym";

export const reporterPseudonym = (issueId: string, personId: string): string => getKeys().hmac(PURPOSE, `issue:${issueId}:${personId}`);
export const mediaOwnerPseudonym = (mediaId: string, personId: string): string => getKeys().hmac(PURPOSE, `media:${mediaId}:${personId}`);
export const actorPseudonym = (personId: string): string => getKeys().hmac("actor-pseudonym", personId);
/** Marks the one media row that is a person's profile photo (stored in issue_media.issue_id as "profile:<key>"). The key is keyed, so the issues store cannot name the person. */
export const profilePhotoKey = (personId: string): string => getKeys().hmac(PURPOSE, `profile-photo:${personId}`);
export const ivrPseudonym = (personId: string): string => getKeys().hmac(PURPOSE, `ivr:${personId}`);

/** Values that are not pseudonyms (already-erased markers) and must be left alone when converting data. */
export const isErasedMarker = (v: string | null | undefined): boolean => !v || v === "erased" || v === "redacted" || v.startsWith("erased:") || v.startsWith("redacted:");

export type LinkKind = "issue" | "media";

/** The row that records one link: a keyed link key (so it is written once) and the reference encrypted. */
function linkRow(personId: string, kind: LinkKind, ref: string, village: string | null | undefined, now: Date) {
  const k = getKeys();
  return { person_id: personId, link_key: k.hmac("issue-link", `${personId}|${kind}|${ref}`), kind, ref_enc: k.encrypt("issue-link", JSON.stringify({ kind, ref })), village_lgd: village ?? null, ts: now.toISOString() };
}

/** Record (idempotently, in the IDENTITY store) that `personId` is behind an issue-store object. `village` enables neighbour sampling by village. */
export function linkPerson(personId: string, kind: LinkKind, ref: string, village?: string | null, now: Date = new Date()): void {
  const r = linkRow(personId, kind, ref, village, now);
  getDb().prepare("INSERT OR IGNORE INTO issue_links (person_id, link_key, kind, ref_enc, village_lgd, ts) VALUES (?,?,?,?,?,?)")
    .run(r.person_id, r.link_key, r.kind, r.ref_enc, r.village_lgd, r.ts);
}
/** Same as linkPerson on the async data layer; pass a transaction handle to record it together with other identity writes. */
export function linkPersonAsync(personId: string, kind: LinkKind, ref: string, village?: string | null, now: Date = new Date(), db: Db = identityDb()): Promise<void> {
  return new IdentityStore(db).addIssueLink(linkRow(personId, kind, ref, village, now));
}

function decodeRef(enc: string): { kind: LinkKind; ref: string } | null {
  try { return JSON.parse(getKeys().decrypt("issue-link", enc)) as { kind: LinkKind; ref: string }; } catch { return null; }
}

const issueIds = (encoded: string[]): string[] => encoded.map(decodeRef).filter((x): x is { kind: LinkKind; ref: string } => !!x).map((x) => x.ref);

/** Issue ids a person is behind (reported, supported, sampled, appealed). Reads the identity store only. */
export function myIssueIds(personId: string): string[] {
  const rows = getDb().prepare("SELECT ref_enc FROM issue_links WHERE person_id = ? AND kind = 'issue'").all(personId) as { ref_enc: string }[];
  return issueIds(rows.map((r) => r.ref_enc));
}
/** Same as myIssueIds on the async data layer. */
export async function myIssueIdsAsync(personId: string, db: Db = identityDb()): Promise<string[]> { return issueIds(await new IdentityStore(db).issueLinkRefs(personId, "issue")); }

function allPseudonyms(personId: string, encoded: string[]): string[] {
  const out = new Set<string>([actorPseudonym(personId), ivrPseudonym(personId)]);
  for (const enc of encoded) {
    const x = decodeRef(enc);
    if (!x) continue;
    out.add(x.kind === "issue" ? reporterPseudonym(x.ref, personId) : mediaOwnerPseudonym(x.ref, personId));
  }
  return [...out];
}

/** Every pseudonym the person has in the issues store: per-issue, per-upload, actor and IVR. */
export function pseudonymsOf(personId: string): string[] {
  const rows = getDb().prepare("SELECT ref_enc FROM issue_links WHERE person_id = ?").all(personId) as { ref_enc: string }[];
  return allPseudonyms(personId, rows.map((r) => r.ref_enc));
}
/** Same as pseudonymsOf on the async data layer. As an erasure subject provider, pass it the handle of the erasure transaction. */
export async function pseudonymsOfAsync(personId: string, db: Db = identityDb()): Promise<string[]> { return allPseudonyms(personId, await new IdentityStore(db).issueLinkRefs(personId)); }

/** Persons who reported in a village (for neighbour sampling), random order, from the identity store's link ledger. */
export function randomVillageReporters(village: string, limit: number): string[] {
  return (getDb().prepare("SELECT DISTINCT person_id FROM issue_links WHERE kind = 'issue' AND village_lgd = ? ORDER BY RANDOM() LIMIT ?").all(village, limit) as { person_id: string }[]).map((r) => r.person_id);
}
/** Same as randomVillageReporters on the async data layer. */
export function randomVillageReportersAsync(village: string, limit: number, db: Db = identityDb()): Promise<string[]> { return new IdentityStore(db).villageReporters(village, limit); }
