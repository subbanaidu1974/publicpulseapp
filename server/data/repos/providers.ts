import { DbError, ident, type Db } from "../types";

/**
 * Provider records on the data layer (S-250): the SMS ledger, the registry of wrapped data keys and the statements a key rotation needs.
 * Same SQL on SQLite and MySQL. The SMS ledger only ever sees a keyed phone hash and an encrypted payload.
 */
export interface SmsRow {
  idem_key: string; phone_hash: string; payload_enc: string | null; template_id: string | null; segments: number; status: string; provider_msg_id: string | null;
  attempts: number; next_attempt_at: number | null; cost_micro: number; cost_known: number; currency: string | null; last_error: string | null; created_at: number; updated_at: number;
}
export interface NewSmsRow { idem_key: string; phone_hash: string; payload_enc: string; template_id: string | null; segments: number; at: number }

/** MySQL can return BIGINT columns and sums as strings; callers compare and add numbers. */
const n = (v: unknown): number => Number(v ?? 0);
const smsRow = (r: SmsRow | undefined): SmsRow | undefined => r && {
  ...r, segments: n(r.segments), attempts: n(r.attempts), next_attempt_at: r.next_attempt_at === null ? null : n(r.next_attempt_at),
  cost_micro: n(r.cost_micro), cost_known: n(r.cost_known), created_at: n(r.created_at), updated_at: n(r.updated_at),
};

export class SmsLedger {
  constructor(private db: Db) {}
  async get(idem: string): Promise<SmsRow | undefined> { return smsRow(await this.db.get<SmsRow>("SELECT * FROM sms_ledger WHERE idem_key = ?", [idem])); }
  /** A new pending message. False when the idempotency key is already there (two sends at once). */
  async insert(r: NewSmsRow): Promise<boolean> {
    try {
      await this.db.run("INSERT INTO sms_ledger (idem_key, phone_hash, payload_enc, template_id, segments, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?,?,?,?,?,'pending',0,?,?,?)",
        [r.idem_key, r.phone_hash, r.payload_enc, r.template_id, r.segments, r.at, r.at, r.at]);
      return true;
    } catch (e) { if (e instanceof DbError && e.kind === "unique") return false; throw e; }
  }
  /** The vendor accepted the message: the payload is dropped. */
  async accepted(idem: string, x: { status: string; messageId: string; attempts: number; costMicro: number; costKnown: boolean; currency: string; error: string | null; at: number }): Promise<void> {
    await this.db.run("UPDATE sms_ledger SET status = ?, provider_msg_id = ?, attempts = ?, payload_enc = NULL, next_attempt_at = NULL, cost_micro = ?, cost_known = ?, currency = ?, last_error = ?, updated_at = ? WHERE idem_key = ?",
      [x.status, x.messageId, x.attempts, x.costMicro, x.costKnown ? 1 : 0, x.currency, x.error, x.at, idem]);
  }
  async retryLater(idem: string, attempts: number, nextAt: number, error: string, at: number): Promise<void> {
    await this.db.run("UPDATE sms_ledger SET status = 'retry', attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE idem_key = ?", [attempts, nextAt, error, at, idem]);
  }
  async dead(idem: string, attempts: number, error: string, at: number): Promise<void> {
    await this.db.run("UPDATE sms_ledger SET status = 'dead', attempts = ?, next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE idem_key = ?", [attempts, error, at, idem]);
  }
  async due(now: number, limit = 100): Promise<string[]> {
    return (await this.db.all<{ idem_key: string }>(`SELECT idem_key FROM sms_ledger WHERE status IN ('pending','retry') AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ${Math.trunc(limit)}`, [now])).map((r) => r.idem_key);
  }
  /** Reads the message a receipt is about with a row lock; call inside a transaction. */
  async lockByMessageId(messageId: string): Promise<SmsRow | undefined> { return smsRow(await this.db.get<SmsRow>(this.db.forUpdate("SELECT * FROM sms_ledger WHERE provider_msg_id = ?"), [messageId])); }
  async failedByReceipt(idem: string, error: string, at: number): Promise<void> {
    await this.db.run("UPDATE sms_ledger SET status = 'failed', payload_enc = NULL, last_error = ?, updated_at = ? WHERE idem_key = ?", [error, at, idem]);
  }
  async setStatus(idem: string, status: string, at: number): Promise<void> { await this.db.run("UPDATE sms_ledger SET status = ?, updated_at = ? WHERE idem_key = ?", [status, at, idem]); }
  async deadLetters(limit: number): Promise<{ idem_key: string; template_id: string | null; attempts: number; last_error: string | null; created_at: number; has: boolean }[]> {
    const rows = await this.db.all<SmsRow>(`SELECT * FROM sms_ledger WHERE status = 'dead' ORDER BY created_at DESC LIMIT ${Math.max(0, Math.trunc(limit))}`);
    return rows.map((r) => ({ idem_key: r.idem_key, template_id: r.template_id, attempts: n(r.attempts), last_error: r.last_error, created_at: n(r.created_at), has: r.payload_enc !== null }));
  }
  async requeue(idem: string, now: number): Promise<boolean> {
    return (await this.db.run("UPDATE sms_ledger SET status = 'retry', attempts = 0, next_attempt_at = ?, updated_at = ? WHERE idem_key = ? AND status = 'dead' AND payload_enc IS NOT NULL", [now, now, idem])).changes > 0;
  }
  async purge(payloadBefore: number, rowBefore: number): Promise<{ payloads: number; rows: number }> {
    const a = await this.db.run("UPDATE sms_ledger SET payload_enc = NULL WHERE payload_enc IS NOT NULL AND status = 'dead' AND updated_at < ?", [payloadBefore]);
    const b = await this.db.run("DELETE FROM sms_ledger WHERE created_at < ? AND status NOT IN ('pending','retry')", [rowBefore]);
    return { payloads: a.changes, rows: b.changes };
  }
  async counts(): Promise<{ pending: number; retrying: number; dead: number }> {
    const c = await this.db.get<{ p: unknown; r: unknown; d: unknown }>("SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS p, SUM(CASE WHEN status='retry' THEN 1 ELSE 0 END) AS r, SUM(CASE WHEN status='dead' THEN 1 ELSE 0 END) AS d FROM sms_ledger");
    return { pending: n(c?.p), retrying: n(c?.r), dead: n(c?.d) };
  }
  /** Spend on messages the vendor accepted, created in [since, until). */
  async spend(since: number, until: number): Promise<{ messages: number; segments: number; micro: number; unknown: number }> {
    const r = await this.db.get<Record<string, unknown>>("SELECT COUNT(*) AS n, COALESCE(SUM(segments),0) AS seg, COALESCE(SUM(cost_micro),0) AS micro, COALESCE(SUM(1 - cost_known),0) AS unk FROM sms_ledger WHERE provider_msg_id IS NOT NULL AND created_at >= ? AND created_at < ?", [since, until]);
    return { messages: n(r?.n), segments: n(r?.seg), micro: n(r?.micro), unknown: n(r?.unk) };
  }
}

export interface KeyRow { purpose: string; version: number; kek_id: string; wrapped: string; created_at: number; retired_at: number | null }

export class ProviderKeys {
  constructor(private db: Db) {}
  async list(): Promise<KeyRow[]> {
    const rows = await this.db.all<KeyRow>("SELECT purpose, version, kek_id, wrapped, created_at, retired_at FROM provider_keys ORDER BY purpose, version");
    return rows.map((r) => ({ ...r, version: n(r.version), created_at: n(r.created_at), retired_at: r.retired_at === null ? null : n(r.retired_at) }));
  }
  async put(r: KeyRow): Promise<void> {
    await this.db.run("INSERT INTO provider_keys (purpose, version, kek_id, wrapped, created_at, retired_at) VALUES (?,?,?,?,?,?)", [r.purpose, r.version, r.kek_id, r.wrapped, r.created_at, r.retired_at]);
  }
  async retire(purpose: string, version: number, at: number): Promise<void> { await this.db.run("UPDATE provider_keys SET retired_at = ? WHERE purpose = ? AND version = ?", [at, purpose, version]); }
}

/** One page of a keyed-hash column and its encrypted source, in key order. Table and column names come from code, never from input. */
export function hashPage(db: Db, t: { table: string; key: string; hash: string; enc: string; where?: string }, after: string, limit: number): Promise<{ k: string; h: string | null; e: string | null }[]> {
  return db.all(`SELECT ${ident(t.key)} AS k, ${ident(t.hash)} AS h, ${ident(t.enc)} AS e FROM ${ident(t.table)} WHERE ${ident(t.key)} > ? ${t.where ? "AND (" + t.where + ")" : ""} ORDER BY ${ident(t.key)} LIMIT ${Math.trunc(limit)}`, [after]);
}
/** Writes the new hash only if the encrypted source is still the one it was computed from. */
export async function replaceHash(db: Db, t: { table: string; key: string; hash: string; enc: string }, key: string, oldEnc: string, newHash: string, newEnc: string): Promise<number> {
  return (await db.run(`UPDATE ${ident(t.table)} SET ${ident(t.hash)} = ?, ${ident(t.enc)} = ? WHERE ${ident(t.key)} = ? AND ${ident(t.enc)} = ?`, [newHash, newEnc, key, oldEnc])).changes;
}
export async function countRows(db: Db, table: string): Promise<number> { return n((await db.get<{ n: unknown }>(`SELECT COUNT(*) AS n FROM ${ident(table)}`))?.n); }
export async function emptyTable(db: Db, table: string): Promise<void> { await db.run(`DELETE FROM ${ident(table)}`); }

/** The statements that move per-object pseudonyms to a new key (issues store and the identity-side link ledger). */
export const issueLinkRows = (identity: Db): Promise<{ person_id: string; link_key: string; kind: string; ref_enc: string }[]> => identity.all("SELECT person_id, link_key, kind, ref_enc FROM issue_links");
export async function replaceIssueLink(identity: Db, personId: string, oldKey: string, newKey: string, refEnc: string): Promise<number> {
  return (await identity.run("UPDATE issue_links SET link_key = ?, ref_enc = ? WHERE person_id = ? AND link_key = ?", [newKey, refEnc, personId, oldKey])).changes;
}
export async function staffIds(identity: Db): Promise<string[]> { return (await identity.all<{ person_id: string }>("SELECT DISTINCT person_id FROM roles")).map((r) => r.person_id); }
export async function countPseudonym(issues: Db, table: string, col: string, value: string, issue?: { col: string; id: string }): Promise<number> {
  const sql = `SELECT COUNT(*) AS n FROM ${ident(table)} WHERE ${issue ? ident(issue.col) + " = ? AND " : ""}${ident(col)} = ?`;
  return n((await issues.get<{ n: unknown }>(sql, issue ? [issue.id, value] : [value]))?.n);
}
export async function replacePseudonym(issues: Db, table: string, col: string, from: string, to: string, issue?: { col: string; id: string }): Promise<number> {
  const sql = `UPDATE ${ident(table)} SET ${ident(col)} = ? WHERE ${issue ? ident(issue.col) + " = ? AND " : ""}${ident(col)} = ?`;
  return (await issues.run(sql, issue ? [to, issue.id, from] : [to, from])).changes;
}
/** Lexicon dual control stores reviewer pseudonyms inside text columns. */
export async function countLexiconReviewer(issues: Db, value: string): Promise<number> {
  return n((await issues.get<{ n: unknown }>("SELECT COUNT(*) AS n FROM lexicon_change WHERE instr(approvals, ?) > 0 OR rejected_by = ?", [value, value]))?.n);
}
export async function replaceLexiconReviewer(issues: Db, from: string, to: string): Promise<number> {
  return (await issues.run("UPDATE lexicon_change SET approvals = replace(approvals, ?, ?), rejected_by = CASE WHEN rejected_by = ? THEN ? ELSE rejected_by END WHERE instr(approvals, ?) > 0 OR rejected_by = ?", [from, to, from, to, from, from])).changes;
}
