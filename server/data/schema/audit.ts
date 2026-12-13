import type { Migration } from "../migrate";
import { AUDIT_GENESIS } from "../auditChain";
import { upgradeMigrations } from "./upgrades";

/**
 * The audit store on the data layer (S-253). `audit_log` and `audit_anchors` have the columns, in the order, of the legacy SQLite store
 * (so `copyTables` moves them unchanged). `audit_head` is new: one row holding the last sequence number and hash; appends lock it, which
 * serialises them, and verification compares it with the last row. After copying an existing log, call `AuditStore.adoptHead()`.
 */
const LOG_COLS = "actor TEXT NOT NULL, action TEXT NOT NULL, object TEXT NOT NULL, meta TEXT NOT NULL, actor_d TEXT NOT NULL, object_d TEXT NOT NULL, meta_d TEXT NOT NULL, redacted INTEGER NOT NULL DEFAULT 0, prev_hash TEXT NOT NULL, hash TEXT NOT NULL";
const MY = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";

export const auditMigrations = (): Migration[] => [
  {
    id: "audit_001_log",
    sql: {
      sqlite: `
CREATE TABLE IF NOT EXISTS audit_log (seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, ${LOG_COLS});
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_hash ON audit_log (hash);
CREATE TABLE IF NOT EXISTS audit_anchors (seq INTEGER NOT NULL, hash TEXT NOT NULL, ts TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, acked_at TEXT, PRIMARY KEY (seq, hash));
CREATE TABLE IF NOT EXISTS audit_head (id INTEGER NOT NULL PRIMARY KEY, seq INTEGER NOT NULL, hash TEXT NOT NULL);
INSERT OR IGNORE INTO audit_head (id, seq, hash) VALUES (1, 0, '${AUDIT_GENESIS}');`,
      mysql: `
CREATE TABLE IF NOT EXISTS audit_log (
  seq BIGINT NOT NULL, ts VARCHAR(24) NOT NULL, actor MEDIUMTEXT NOT NULL, action MEDIUMTEXT NOT NULL, object MEDIUMTEXT NOT NULL, meta MEDIUMTEXT NOT NULL,
  actor_d CHAR(64) NOT NULL, object_d CHAR(64) NOT NULL, meta_d CHAR(64) NOT NULL, redacted TINYINT NOT NULL DEFAULT 0, prev_hash CHAR(64) NOT NULL, hash CHAR(64) NOT NULL,
  PRIMARY KEY (seq), UNIQUE KEY uq_audit_hash (hash)
) ${MY};
CREATE TABLE IF NOT EXISTS audit_anchors (
  seq BIGINT NOT NULL, hash CHAR(64) NOT NULL, ts VARCHAR(24) NOT NULL, status VARCHAR(16) NOT NULL, attempts INT NOT NULL DEFAULT 0, last_error TEXT, acked_at VARCHAR(24),
  PRIMARY KEY (seq, hash)
) ${MY};
CREATE TABLE IF NOT EXISTS audit_head (id TINYINT NOT NULL PRIMARY KEY, seq BIGINT NOT NULL, hash CHAR(64) NOT NULL) ${MY};
INSERT IGNORE INTO audit_head (id, seq, hash) VALUES (1, 0, '${AUDIT_GENESIS}');`,
    },
  },
  ...upgradeMigrations("audit"),
];
