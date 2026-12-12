import type { Migration } from "../migrate";

/**
 * The shared operations store (S-266, S-264): the few things several app servers must agree on. It is its own database (CIVIC_SHARED_DB, a
 * SQLite file, or CIVIC_SHARED_DB_URL, a MySQL schema), never one of the civic stores, so their generated schema files are untouched.
 * No person id, phone or address is kept here: lease names are job names or row ids, rate keys are keyed hashes.
 */
export const sharedMigrations = (): Migration[] => [
  {
    id: "shared_001_job_lease",
    sql: {
      sqlite: "CREATE TABLE IF NOT EXISTS job_lease (name TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, next_due_at TEXT NOT NULL, renewed_at TEXT NOT NULL)",
      mysql: "CREATE TABLE IF NOT EXISTS job_lease (name VARCHAR(190) NOT NULL PRIMARY KEY, owner VARCHAR(190) NOT NULL DEFAULT '', expires_at VARCHAR(24) NOT NULL, next_due_at VARCHAR(24) NOT NULL, renewed_at VARCHAR(24) NOT NULL) ENGINE=InnoDB",
    },
  },
  {
    id: "shared_002_edge_bucket",
    sql: {
      sqlite: "CREATE TABLE IF NOT EXISTS edge_bucket (key_hash TEXT NOT NULL PRIMARY KEY, scope TEXT NOT NULL, tokens REAL NOT NULL, at_ms INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS edge_bucket_idle ON edge_bucket(scope, at_ms)",
      mysql: "CREATE TABLE IF NOT EXISTS edge_bucket (key_hash VARCHAR(190) NOT NULL PRIMARY KEY, scope VARCHAR(64) NOT NULL, tokens DOUBLE NOT NULL, at_ms BIGINT NOT NULL, KEY edge_bucket_idle (scope, at_ms)) ENGINE=InnoDB",
    },
  },
  {
    // S-264: fixed-window counters for the RateStore seam (server/shared/rateStore.ts). One row per limiter+key; the row is reset in place when its window has passed.
    id: "shared_003_rate_counter",
    sql: {
      sqlite: "CREATE TABLE IF NOT EXISTS rate_counter (key_hash TEXT NOT NULL PRIMARY KEY, scope TEXT NOT NULL, win_start INTEGER NOT NULL, cnt INTEGER NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS rate_counter_expiry ON rate_counter(expires_at)",
      mysql: "CREATE TABLE IF NOT EXISTS rate_counter (key_hash VARCHAR(190) NOT NULL PRIMARY KEY, scope VARCHAR(64) NOT NULL, win_start BIGINT NOT NULL, cnt INT NOT NULL, expires_at BIGINT NOT NULL, KEY rate_counter_expiry (expires_at)) ENGINE=InnoDB",
    },
  },
];
