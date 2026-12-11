/**
 * The audit store on the data layer (S-253). Same chain, digests, scrubbing and redaction as the synchronous writer in server/civic/core:
 * the hash functions are shared (../auditChain.ts), so a log written by either side verifies on the other.
 *
 * Appending locks the single `audit_head` row inside a transaction, so concurrent writers (also on several servers) get a gap-free chain.
 * Database users (server/data/grants.ts): the application may INSERT and SELECT rows but never UPDATE or DELETE them; redaction for erasure
 * runs as a separate user that may update only the clear columns and the `redacted` flag; the verifier may only SELECT.
 *
 * The running application still writes through the synchronous `audit()` (SQLite audit store): it is called inside synchronous transactions all
 * over the code. `auditAsync` (server/civic/core) is for callers that are async all the way up; it uses the synchronous writer until
 * `useAuditWriter(db)` switches it to this store, which also makes the synchronous `audit()` refuse to run (the cutover, S-256).
 */
import { scrubAuditMeta } from "../../civic/core/auditscrub";
import { AUDIT_GENESIS, AUDIT_REDACTED, AUDIT_REDACTED_FROZEN, auditRowHash, canonicalJson } from "../auditChain";
import { DbError, type Db } from "../types";

export interface AuditKeys { hmac(purpose: string, value: string): string }
export interface AuditAnchor { seq: number; hash: string; ts: string }
export interface AuditCheck { ok: boolean; checked: number; brokenAt?: number; reason?: string; anchorMismatch?: number }
export interface AuditLogRow { seq: number; ts: string; actor: string; action: string; object: string; meta: string; actor_d: string; object_d: string; meta_d: string; redacted: number; prev_hash: string; hash: string }

const PAGE = 1000;
const refersTo = (value: string, subject: string): boolean => value === subject || value.endsWith(":" + subject);

export class AuditStore {
  /** `redactor` is the handle `redactFor` runs on when it differs from `db`: on MySQL the application user cannot UPDATE log rows, a separate user can (grants.ts). */
  constructor(private db: Db, private keys: AuditKeys, private now: () => Date = () => new Date(), private redactor: Db = db) {}

  /** Adds one entry at the end of the chain. Metadata is scrubbed exactly as the synchronous `audit()` does it. */
  append(actor: string, action: string, object: string, meta?: Record<string, unknown>): Promise<{ seq: number; hash: string }> {
    const metaJson = canonicalJson(scrubAuditMeta(meta));
    const ts = this.now().toISOString();
    return this.db.tx((t) => this.write(t, actor, action, object, metaJson, ts));
  }

  private async lockHead(t: Db): Promise<{ seq: number; hash: string }> {
    const head = await t.get<{ seq: number | string; hash: string }>(t.forUpdate("SELECT seq, hash FROM audit_head WHERE id = 1"));
    if (!head) throw new Error("audit_head has no row: run the audit migrations");
    return { seq: Number(head.seq), hash: head.hash };
  }

  private async write(t: Db, actor: string, action: string, object: string, metaJson: string, ts: string): Promise<{ seq: number; hash: string }> {
    const head = await this.lockHead(t);
    const seq = head.seq + 1;
    const row = { seq, ts, action, actor_d: this.keys.hmac("audit", actor), object_d: this.keys.hmac("audit", object), meta_d: this.keys.hmac("audit", metaJson) };
    const hash = auditRowHash(head.hash, row);
    // A duplicate seq here means the head is behind the log (rows copied in without adoptHead, or the head was moved back): the append fails.
    await t.run("INSERT INTO audit_log (seq, ts, actor, action, object, meta, actor_d, object_d, meta_d, redacted, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,0,?,?)",
      [seq, ts, actor, action, object, metaJson, row.actor_d, row.object_d, row.meta_d, head.hash, hash]);
    await t.run("UPDATE audit_head SET seq = ?, hash = ? WHERE id = 1", [seq, hash]);
    return { seq, hash };
  }

  /**
   * Erasure: blanks actor, object and meta of every row that refers to `subjectId` (bare id or "kind:<id>") and records the redaction as an
   * `audit.redact` entry in the same transaction. The digests and hashes stay, so the chain still verifies. Runs on the redaction user's handle
   * (the constructor's `redactor`), the one that may update the clear columns.
   */
  redactFor(subjectId: string): Promise<number> {
    return this.redactor.tx(async (t) => {
      await this.lockHead(t);
      const like = "%:" + subjectId.replace(/[\\%_]/g, (c) => "\\" + c);
      const escape = t.engine === "mysql" ? "'\\\\'" : "'\\'";
      const rows = await t.all<{ seq: number | string; actor: string; object: string }>(
        `SELECT seq, actor, object FROM audit_log WHERE redacted = 0 AND (actor = ? OR object = ? OR actor LIKE ? ESCAPE ${escape} OR object LIKE ? ESCAPE ${escape}) ORDER BY seq`,
        [subjectId, subjectId, like, like]);
      // LIKE ignores case on some engines and collations; the exact test is done here.
      const seqs = rows.filter((r) => refersTo(r.actor, subjectId) || refersTo(r.object, subjectId)).map((r) => Number(r.seq));
      if (!seqs.length) return 0;
      for (const seq of seqs) await t.run("UPDATE audit_log SET actor = ?, object = ?, meta = ?, redacted = 1 WHERE seq = ?", [AUDIT_REDACTED, AUDIT_REDACTED, "{}", seq]);
      await this.write(t, "system", "audit.redact", "audit_log", canonicalJson(scrubAuditMeta({ seqs, reason: "erasure" })), this.now().toISOString());
      return seqs.length;
    });
  }

  /** Verifies the whole chain, the digests of unredacted rows, the redaction records, the head row and the given anchors. Read-only. */
  verify(externalAnchors: AuditAnchor[] = []): Promise<AuditCheck> {
    return this.db.tx(async (t) => {
      const chain = await this.verifyRows(t, [...(await this.ackedOn(t)), ...externalAnchors]);
      if (!chain.result.ok) return chain.result;
      const head = await t.get<{ seq: number | string; hash: string }>("SELECT seq, hash FROM audit_head WHERE id = 1");
      if (!head || Number(head.seq) !== chain.result.checked || head.hash !== chain.last) return { ok: false, checked: chain.result.checked, reason: "audit_head does not match the last row (rows removed from the end, or the head was moved)" };
      return chain.result;
    });
  }

  /**
   * The same check for a log without `audit_head`: the SQLite store the application writes today. The whole log is read in ONE statement and
   * no transaction is opened, so the synchronous writer on the same handle is never caught inside one. Read-only.
   */
  async verifyWithoutHead(anchors: AuditAnchor[] = []): Promise<AuditCheck> {
    const all = await this.db.all<AuditLogRow>("SELECT * FROM audit_log ORDER BY seq ASC");
    return (await this.verifyRows(this.db, anchors, all, true)).result;
  }

  /**
   * Checks the rows page by page, or exactly the `snapshot` rows when given. `frozen` is the SQLite copy left behind by the cutover: an erasure after
   * the switch marks its rows `redacted = 2` (AUDIT_REDACTED_FROZEN), whose record is the `audit.redact` entry of the live log, not of this file.
   */
  private async verifyRows(t: Db, anchors: AuditAnchor[], snapshot?: AuditLogRow[], frozen = false): Promise<{ result: AuditCheck; last: string }> {
    const redactedSeqs = new Set<number>();
    const records = snapshot ? snapshot.filter((r) => r.action === "audit.redact" && !Number(r.redacted))
      : await t.all<{ meta: string }>("SELECT meta FROM audit_log WHERE action = 'audit.redact' AND redacted = 0");
    for (const r of records) {
      try { for (const s of (JSON.parse(r.meta) as { seqs?: number[] }).seqs ?? []) redactedSeqs.add(s); } catch { /* the digest check below catches it */ }
    }
    const wanted = new Set(anchors.map((a) => a.seq));
    const anchored = new Map<number, string>();
    let prev = AUDIT_GENESIS;
    let n = 0;
    const bad = (result: AuditCheck) => ({ result, last: prev });
    for (let page = 0; ; page++) {
      const rows = snapshot ? (page ? [] : snapshot) : await t.all<AuditLogRow>(`SELECT * FROM audit_log WHERE seq > ? ORDER BY seq ASC LIMIT ${PAGE}`, [n]);
      if (!rows.length) break;
      for (const raw of rows) {
        const r = { ...raw, seq: Number(raw.seq), redacted: Number(raw.redacted) };
        n++;
        if (r.seq !== n) return bad({ ok: false, checked: n - 1, brokenAt: n, reason: "sequence gap (row deleted or inserted)" });
        if (r.prev_hash !== prev) return bad({ ok: false, checked: n - 1, brokenAt: r.seq, reason: "prev_hash mismatch" });
        if (auditRowHash(prev, r) !== r.hash) return bad({ ok: false, checked: n - 1, brokenAt: r.seq, reason: "row hash mismatch" });
        if (frozen && r.redacted === AUDIT_REDACTED_FROZEN) {
          // blanked after the cutover; the clear columns are no longer checkable and the hash already covers the digests
        } else if (r.redacted) {
          if (!redactedSeqs.has(r.seq)) return bad({ ok: false, checked: n - 1, brokenAt: r.seq, reason: "row marked redacted without an audit.redact record" });
        } else if (this.keys.hmac("audit", r.actor) !== r.actor_d || this.keys.hmac("audit", r.object) !== r.object_d || this.keys.hmac("audit", r.meta) !== r.meta_d) {
          return bad({ ok: false, checked: n - 1, brokenAt: r.seq, reason: "row content does not match its digest (edited)" });
        }
        if (wanted.has(r.seq)) anchored.set(r.seq, r.hash);
        prev = r.hash;
      }
    }
    for (const a of anchors) if (anchored.get(a.seq) !== a.hash) return bad({ ok: false, checked: n, anchorMismatch: a.seq, reason: "external anchor does not match chain" });
    return { result: { ok: true, checked: n }, last: prev };
  }

  /**
   * Sets the head to the last row after a log was copied in (cutover). Refuses a chain that does not verify, and never moves the head
   * backwards: a log shorter than the head means rows are missing.
   */
  adoptHead(): Promise<{ seq: number; hash: string }> {
    return this.db.tx(async (t) => {
      const head = await this.lockHead(t);
      const chain = await this.verifyRows(t, await this.ackedOn(t));
      if (!chain.result.ok) throw new Error(`the audit chain does not verify (${chain.result.reason}); the head is not changed`);
      if (chain.result.checked < head.seq) throw new Error(`the log has ${chain.result.checked} rows but the head is at ${head.seq}: rows are missing; the head is not changed`);
      await t.run("UPDATE audit_head SET seq = ?, hash = ? WHERE id = 1", [chain.result.checked, chain.last]);
      return { seq: chain.result.checked, hash: chain.last };
    });
  }

  /** Latest chain head with the number of entries; null when the log is empty. */
  async head(): Promise<{ seq: number; hash: string; ts: string; count: number } | null> {
    // One statement, so an append between two reads cannot make the count disagree with the head.
    const last = await this.db.get<{ seq: number | string; hash: string; ts: string; c: number | string }>("SELECT seq, hash, ts, (SELECT COUNT(*) FROM audit_log) AS c FROM audit_log ORDER BY seq DESC LIMIT 1");
    return last ? { seq: Number(last.seq), hash: last.hash, ts: last.ts, count: Number(last.c) } : null;
  }

  /** Public, redacted view of the chain (no actor, object or metadata), the same shape as `auditPublicEntries`. */
  async publicEntries(fromSeq = 1, limit = 200): Promise<{ entries: { seq: number; hour: string; class: string; prev_hash: string; hash: string }[]; next_from: number | null }> {
    const from = Math.max(1, Math.floor(Number(fromSeq)) || 1);
    const lim = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 200));
    const rows = await this.db.all<{ seq: number | string; ts: string; action: string; prev_hash: string; hash: string }>(`SELECT seq, ts, action, prev_hash, hash FROM audit_log WHERE seq >= ? ORDER BY seq ASC LIMIT ${lim + 1}`, [from]);
    const entries = rows.slice(0, lim).map((r) => ({ seq: Number(r.seq), hour: r.ts.slice(0, 13) + ":00:00Z", class: r.action.split(/[._]/)[0].slice(0, 24), prev_hash: r.prev_hash, hash: r.hash }));
    return { entries, next_from: rows.length > lim ? Number(rows[lim].seq) : null };
  }

  /** The row hash at a sequence number (compared with what an external anchor or witness holds). */
  async hashAt(seq: number): Promise<string | null> {
    return (await this.db.get<{ hash: string }>("SELECT hash FROM audit_log WHERE seq = ?", [seq]))?.hash ?? null;
  }
  /** How many entries each action has (public counts; no actors, objects or metadata). */
  async actionCounts(): Promise<{ action: string; n: number }[]> {
    return (await this.db.all<{ action: string; n: number | string }>("SELECT action, COUNT(*) AS n FROM audit_log GROUP BY action ORDER BY action")).map((r) => ({ action: r.action, n: Number(r.n) }));
  }

  // The local anchor ledger of the HTTP witness: pending until the witness acknowledges.
  async addPendingAnchor(a: AuditAnchor): Promise<void> {
    // A plain INSERT, not an upsert: on MySQL an upsert needs UPDATE on the key columns, which the application user does not have.
    try { await this.db.run("INSERT INTO audit_anchors (seq, hash, ts, status, attempts) VALUES (?,?,?,'pending',0)", [a.seq, a.hash, a.ts]); }
    catch (e) { if (!(e instanceof DbError && e.kind === "unique")) throw e; }
  }
  async ackAnchor(a: AuditAnchor, atIso: string): Promise<void> {
    await this.db.run("UPDATE audit_anchors SET status = 'acked', attempts = attempts + 1, last_error = NULL, acked_at = ? WHERE seq = ? AND hash = ?", [atIso, a.seq, a.hash]);
  }
  async failAnchor(a: AuditAnchor, error: string): Promise<void> {
    await this.db.run("UPDATE audit_anchors SET attempts = attempts + 1, last_error = ? WHERE seq = ? AND hash = ?", [error.slice(0, 120), a.seq, a.hash]);
  }
  private async anchorsOn(t: Db, status: "pending" | "acked"): Promise<AuditAnchor[]> {
    return (await t.all<{ seq: number | string; hash: string; ts: string }>("SELECT seq, hash, ts FROM audit_anchors WHERE status = ? ORDER BY seq", [status])).map((r) => ({ seq: Number(r.seq), hash: r.hash, ts: r.ts }));
  }
  private ackedOn(t: Db): Promise<AuditAnchor[]> { return this.anchorsOn(t, "acked"); }
  pendingAnchors(): Promise<AuditAnchor[]> { return this.anchorsOn(this.db, "pending"); }
  ackedAnchors(): Promise<AuditAnchor[]> { return this.ackedOn(this.db); }
}

/** How many audit entries each block-related action has (the integrity dashboard; counts only, no actors). */
export async function blockActionCounts(db: Db): Promise<{ action: string; n: number }[]> {
  const rows = await db.all<{ action: string; n: number | string }>("SELECT action, COUNT(*) AS n FROM audit_log WHERE action LIKE '%block%' GROUP BY action ORDER BY action");
  return rows.map((r) => ({ action: r.action, n: Number(r.n) }));
}
