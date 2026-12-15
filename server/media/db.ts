/**
 * The content database (S-258): media objects live apart from the four civic stores, in their own SQLite file or their own MySQL database
 * (pp_content), and never in the identity store. MEDIA_DB_URL (mysql://...) selects MySQL; otherwise MEDIA_DB names a SQLite file, by default
 * `civic.content.db` beside the civic databases. It is opened and migrated on first use, so nothing is created while uploads are off.
 */
import fs from "node:fs";
import path from "node:path";
import { migrate, MysqlDb, parseMysqlUrl, SqliteDb, type Db, type Migration } from "../data";
import { observeDb } from "../data/observe";
import { baseDbPath } from "../civic/core/stores";

const TABLES = (mysql: boolean) => `
CREATE TABLE IF NOT EXISTS media_object (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(128) NOT NULL,
  purpose VARCHAR(32) NOT NULL,
  state VARCHAR(12) NOT NULL CHECK (state IN ('pending','scanning','ready','rejected','deleted')),
  content_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  owner_item VARCHAR(64),
  object_key VARCHAR(200),
  stored_bytes BIGINT,
  stored_sha256 CHAR(64),
  reject_reason VARCHAR(60),
  created_at VARCHAR(24) NOT NULL,
  upload_expires_at VARCHAR(24) NOT NULL,
  put_at VARCHAR(24),
  completed_at VARCHAR(24),
  retention_until VARCHAR(24),
  deleted_at VARCHAR(24)${mysql ? `,
  KEY media_object_state (state, created_at),
  KEY media_object_retention (retention_until),
  KEY media_object_owner (owner_id)` : ""}
);
CREATE TABLE IF NOT EXISTS media_variant (
  media_id VARCHAR(32) NOT NULL,
  variant VARCHAR(40) NOT NULL,
  object_key VARCHAR(200) NOT NULL,
  content_type VARCHAR(100) NOT NULL,
  width INTEGER,
  height INTEGER,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  PRIMARY KEY (media_id, variant)
);
${mysql ? "" : `CREATE INDEX IF NOT EXISTS media_object_state ON media_object(state, created_at);
CREATE INDEX IF NOT EXISTS media_object_retention ON media_object(retention_until);
CREATE INDEX IF NOT EXISTS media_object_owner ON media_object(owner_id);`}
`;

export const MEDIA_MIGRATIONS: Migration[] = [
  { id: "media_001_objects", sql: { sqlite: TABLES(false), mysql: TABLES(true) } },
  // S-262: the purge and the orphan sweeper look objects up by key.
  {
    id: "media_002_keys",
    sql: {
      sqlite: "CREATE INDEX IF NOT EXISTS media_object_key ON media_object(object_key);\nCREATE INDEX IF NOT EXISTS media_variant_key ON media_variant(object_key);",
      mysql: "ALTER TABLE media_object ADD INDEX media_object_key (object_key);\nALTER TABLE media_variant ADD INDEX media_variant_key (object_key);",
    },
  },
  // S-259: where a migrated object came from ("issue_media:<id>"), so the tool can run twice and roll back. Empty for uploads. Unique, so a re-run cannot add it twice.
  {
    id: "media_003_source",
    sql: {
      sqlite: "ALTER TABLE media_object ADD COLUMN source_ref VARCHAR(80);\nCREATE UNIQUE INDEX media_object_source ON media_object(source_ref);",
      mysql: "ALTER TABLE media_object ADD COLUMN source_ref VARCHAR(80) NULL, ADD UNIQUE KEY media_object_source (source_ref);",
    },
  },
  // S-269: which broadcast item (identity store, vcast_videos.id) shows which video object, and the processing state of the file. Ids only: no person.
  {
    id: "media_004_library_video",
    sql: `CREATE TABLE IF NOT EXISTS media_library_video (
  video_id VARCHAR(36) NOT NULL PRIMARY KEY,
  media_id VARCHAR(32) NOT NULL,
  transcode_state VARCHAR(10) NOT NULL DEFAULT 'queued' CHECK (transcode_state IN ('queued','running','ready','failed')),
  transcode_error VARCHAR(200),
  replaces VARCHAR(36),
  created_at VARCHAR(24) NOT NULL,
  UNIQUE (media_id)
);`,
  },
  // S-260: when a transcode started and how many times it was tried, so a run that died is picked up again and a file that keeps failing stops.
  {
    id: "media_005_transcode_attempts",
    sql: {
      sqlite: "ALTER TABLE media_library_video ADD COLUMN transcode_started_at VARCHAR(24);\nALTER TABLE media_library_video ADD COLUMN transcode_attempts INTEGER NOT NULL DEFAULT 0;",
      mysql: "ALTER TABLE media_library_video ADD COLUMN transcode_started_at VARCHAR(24) NULL, ADD COLUMN transcode_attempts INT NOT NULL DEFAULT 0;",
    },
  },
  // S-260: captions of broadcast items (identity store, vcast_videos.id), one WebVTT text per language. No person.
  {
    id: "media_006_captions",
    sql: `CREATE TABLE IF NOT EXISTS media_caption (
  video_id VARCHAR(36) NOT NULL,
  lang VARCHAR(2) NOT NULL CHECK (lang IN ('en','te')),
  vtt TEXT NOT NULL,
  updated_at VARCHAR(24) NOT NULL,
  PRIMARY KEY (video_id, lang)
);`,
  },
  // S-306: the scan queue (one row per upload waiting to be scanned, with its state, tries and next try) and the open multipart uploads of an S3 store.
  // Ids and states only: no file content, no person.
  {
    id: "media_007_scan_queue_multipart",
    sql: `CREATE TABLE IF NOT EXISTS media_scan (
  media_id VARCHAR(32) NOT NULL PRIMARY KEY,
  state VARCHAR(8) NOT NULL CHECK (state IN ('pending','clean','infected','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at VARCHAR(24) NOT NULL,
  claimed_at VARCHAR(24),
  last_error VARCHAR(60),
  created_at VARCHAR(24) NOT NULL,
  updated_at VARCHAR(24) NOT NULL
);
CREATE TABLE IF NOT EXISTS media_multipart (
  media_id VARCHAR(32) NOT NULL PRIMARY KEY,
  upload_id VARCHAR(200) NOT NULL,
  part_size BIGINT NOT NULL,
  part_count INTEGER NOT NULL,
  created_at VARCHAR(24) NOT NULL
);`,
  },
];

export function migrateContent(db: Db): Promise<{ applied: string[] }> {
  return migrate(db, MEDIA_MIGRATIONS, { lockName: "pp_content_migrate" });
}

export function contentDbFile(): string {
  if (process.env.MEDIA_DB) return process.env.MEDIA_DB;
  const base = baseDbPath();
  if (base === ":memory:") return ":memory:";
  const isDir = /[\\/]$/.test(base) || (fs.existsSync(base) && fs.statSync(base).isDirectory());
  return isDir ? path.join(base, "content.db") : base.replace(/(\.db)?$/, ".content.db");
}

function open(): Db {
  const url = process.env.MEDIA_DB_URL;
  if (url) return new MysqlDb({ ...parseMysqlUrl(url, new URL(url).pathname.replace(/^\//, "") || "pp_content"), poolSize: 4 });
  const file = contentDbFile();
  if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  return SqliteDb.open(file);
}

let current: Promise<Db> | null = null;
export function contentDb(): Promise<Db> {
  current ??= (async () => { const db = open(); await migrateContent(db); return observeDb(db, { store: "content" }); })().catch((e) => { current = null; throw e; });
  return current;
}
/** Tests: use this database (already migrated), or forget the cached one. */
export function setContentDb(db: Db | null): void { current = db ? Promise.resolve(db) : null; }
