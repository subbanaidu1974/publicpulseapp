import { checksumOf, migrate, migrationGaps, type Migration } from "../migrate";
import type { Db } from "../types";

/**
 * The record behind the Idempotency-Key header (S-265), in its own database. A row holds only keyed hashes (of who, which route and which key; of
 * the request body) and the saved answer, already encrypted by the caller: no person id, no request, no readable answer. Rows expire.
 * Same SQL on SQLite and MySQL; only the table definition differs.
 */
export const IDEMPOTENCY_MIGRATIONS: Migration[] = [{
  id: "idem_001_core",
  sql: {
    sqlite: `CREATE TABLE api_idempotency (
      k VARCHAR(64) NOT NULL PRIMARY KEY, claim VARCHAR(36) NOT NULL, body_hash VARCHAR(64) NOT NULL, status INTEGER, response TEXT,
      created_at VARCHAR(24) NOT NULL, expires_at VARCHAR(24) NOT NULL);
    CREATE INDEX idx_api_idempotency_expiry ON api_idempotency (expires_at);`,
    mysql: `CREATE TABLE IF NOT EXISTS api_idempotency (
      k VARCHAR(64) NOT NULL PRIMARY KEY, claim VARCHAR(36) NOT NULL, body_hash VARCHAR(64) NOT NULL, status INTEGER, response MEDIUMTEXT,
      created_at VARCHAR(24) NOT NULL, expires_at VARCHAR(24) NOT NULL, KEY idx_api_idempotency_expiry (expires_at));`,
  },
}];

/** `status` null: the first request with this key has not answered yet. */
export interface IdempotencyRow { k: string; claim: string; body_hash: string; status: number | null; response: string | null; created_at: string; expires_at: string }

export class IdempotencyStore {
  constructor(private db: Db) {}
  static async migrated(db: Db): Promise<IdempotencyStore> { await migrate(db, IDEMPOTENCY_MIGRATIONS, { lockName: "pp_migrate_idempotency" }); return new IdempotencyStore(db); }
  /** For a database the db-migrate job may already have prepared: nothing is migrated (so no DDL right is needed) when every migration is there. */
  static async ensureSchema(db: Db): Promise<void> {
    const expected = IDEMPOTENCY_MIGRATIONS.map((m) => ({ id: m.id, checksum: checksumOf((m.sql as { mysql: string }).mysql) }));
    const gaps = await migrationGaps(db, expected).catch(() => null); // no migrations table yet
    if (!gaps || gaps.pending.length || gaps.drift.length) await IdempotencyStore.migrated(db); // drift is refused by the runner
  }

  /** True when this request is the first holder of the key (the primary key decides, so of any number of concurrent requests one wins). */
  async claim(r: { k: string; claim: string; body_hash: string; created_at: string; expires_at: string }): Promise<boolean> {
    try {
      await this.db.run("INSERT INTO api_idempotency (k, claim, body_hash, created_at, expires_at) VALUES (?,?,?,?,?)", [r.k, r.claim, r.body_hash, r.created_at, r.expires_at]);
      return true;
    } catch (e) { if ((e as { kind?: string }).kind === "unique") return false; throw e; }
  }
  async find(k: string): Promise<IdempotencyRow | undefined> {
    const r = await this.db.get<IdempotencyRow>("SELECT k, claim, body_hash, status, response, created_at, expires_at FROM api_idempotency WHERE k = ?", [k]);
    return r && { ...r, status: r.status == null ? null : Number(r.status) };
  }
  /** Saves the answer, only while the caller still holds the key. */
  async complete(k: string, claim: string, status: number, response: string): Promise<void> {
    await this.db.run("UPDATE api_idempotency SET status = ?, response = ? WHERE k = ? AND claim = ?", [status, response, k, claim]);
  }
  /** Gives the key up (the request did not end in an answer worth repeating), only while the caller still holds it. */
  async release(k: string, claim: string): Promise<void> { await this.db.run("DELETE FROM api_idempotency WHERE k = ? AND claim = ?", [k, claim]); }
  async purge(nowIso: string): Promise<number> { return Number((await this.db.run("DELETE FROM api_idempotency WHERE expires_at <= ?", [nowIso])).changes); }
  async count(): Promise<number> { return Number((await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM api_idempotency"))!.n); }
}
