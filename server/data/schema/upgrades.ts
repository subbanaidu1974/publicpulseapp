import { checksumOf, type Migration } from "../migrate";

/**
 * How a release carries schema and row changes to a store that already runs on MySQL (S-256). SQLite migrations never reach such a store.
 *
 *  - BASELINE: the SQLite migrations the MySQL baseline of each store already contains, with the sha256 of their SQL, and the sha256 of the
 *    baseline itself. FROZEN: databases have applied it, so neither the list nor the files are ever regenerated.
 *  - UPGRADES: one entry for every SQLite migration added after the baseline, appended in the order it was added and never edited. The
 *    db:migrate job applies them as numbered MySQL migrations, and the app refuses to start on a database that does not have them all.
 *
 * tests/backend/schemaUpgrades.test.ts fails for a SQLite migration that is in neither list. How to write an entry: docs/backend/MIGRATIONS.md.
 */
export type UpgradeStore = "identity" | "issues" | "survey" | "audit";

export interface Upgrade {
  /** The id of the SQLite migration this is the MySQL counterpart of, and the sha256 of its SQL. */
  sqlite: string; sqliteSha256: string;
  /** MySQL DDL (CREATE, ALTER, DROP). MySQL commits each statement by itself. */
  schema?: string;
  /**
   * Row changes, one statement each, run after `schema` in one transaction. Skipped on a database that is being created: its rows are copied
   * from SQLite, which already has them. Not for the audit log, which is append-only.
   */
  rows?: string[];
  /** Instead of `schema` and `rows`: why the SQLite migration needs nothing on MySQL. */
  none?: string;
}

export const UPGRADES: Record<UpgradeStore, Upgrade[]> = {
  identity: [{
    sqlite: "photo_submissions_002_media_id", sqliteSha256: "b16b11ca5bf31fb8d1f020f048d2bb90255e57d591321d96db6c1a97a87c8249",
    schema: "ALTER TABLE photo_submissions ADD COLUMN media_id MEDIUMTEXT COLLATE utf8mb4_bin;",
  }, {
    // S-274: reads that scanned a table; prefix indexes where the baseline column is MEDIUMTEXT
    sqlite: "households_004_indexes", sqliteSha256: "23237b282010d5cca4d24d3b504c4877abdacdb0deef644265d7e3fb76e7a433",
    schema: [
      "CREATE INDEX idx_hh_household_head ON hh_household (head_person_id(190));",
      "CREATE INDEX idx_hh_member_household ON hh_member (household_id(190), created_at);",
      "CREATE INDEX idx_hh_invite_household ON hh_invite (household_id(190), status(16));",
    ].join("\n"),
  }, {
    sqlite: "identity_005_enrolment_code_index", sqliteSha256: "568d893f11fb4328bebb356f96fa713ffd03f143697ac67a8ffba82f5b4ea002",
    schema: "CREATE INDEX idx_enrolments_code ON enrolments (code_hash(190));",
  }, {
    // personal document vault: ciphertext only (server/civic/vault)
    sqlite: "vault_001_tables", sqliteSha256: "d15e1d173d896192f8b4a390fef65a909cded2c6da06ff91a42277842199523d",
    schema: [
      "CREATE TABLE IF NOT EXISTS vault_keys (person_id VARCHAR(190) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY, wrapped MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL, created_at MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL);",
      "CREATE TABLE IF NOT EXISTS vault_docs (person_id VARCHAR(190) COLLATE utf8mb4_bin NOT NULL, kind VARCHAR(190) COLLATE utf8mb4_bin NOT NULL, data MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL, bytes BIGINT NOT NULL, updated_at MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL, PRIMARY KEY (person_id, kind));",
    ].join("\n"),
  }],
  issues: [{
    // officer rebuttals by issue (S-268); a prefix index, because both columns are MEDIUMTEXT in the baseline
    sqlite: "issues_006_rebuttal_index", sqliteSha256: "dacf4547114f520625078dc72137547459d7c75da9ed20215fa4b13c314d4054",
    schema: "CREATE INDEX officer_rebuttal_issue ON officer_rebuttal (issue_id(190), at(32));",
  }, {
    // D8: the heartbeat that tells how far a read replica is behind
    sqlite: "issues_007_read_heartbeat", sqliteSha256: "823677de2b4be627d0dd2990f7d90a1a7c2a4bbf89a9f22bed903e59d143635a",
    schema: "CREATE TABLE read_heartbeat (id INT NOT NULL PRIMARY KEY, at BIGINT NOT NULL);",
  }, {
    // S-268: reads of the slow query log that scanned a table; prefix indexes, the columns are MEDIUMTEXT in the baseline
    sqlite: "issues_008_sweep_indexes", sqliteSha256: "9dee8f6ac1738282858ebd02d6f74643e9aa2cd3c17a89149d9c96eec7dba236",
    schema: [
      "CREATE INDEX issue_confirm_due ON issue (status(16), confirm_deadline(32));",
      "CREATE INDEX issue_gps_expiry ON issue (gps_exact_until(32));",
      "CREATE INDEX officer_rebuttal_tag ON officer_rebuttal (officer_tag(190), at(32));",
    ].join("\n"),
  }],
  survey: [{
    sqlite: "consult_003_audio_media_id", sqliteSha256: "4e0a52a0fcb02c5dc91215bda02ae7a4919411ce358db65539d1ceedde5bbe74",
    schema: "ALTER TABLE consultation_audio_files ADD COLUMN media_id MEDIUMTEXT COLLATE utf8mb4_bin;",
  }],
  audit: [],
};

export const BASELINE_ID: Record<UpgradeStore, string> = { identity: "identity_mysql_001_baseline", issues: "issues_mysql_001_baseline", survey: "survey_mysql_001_baseline", audit: "audit_001_log" };

export const BASELINE: Record<UpgradeStore, { mysqlSha256: string; covers: Record<string, string> }> = {
  identity: {
    mysqlSha256: "8499469c484d67425b941268f887cb48317ba3843cbe5414d6efc99b356deaf9",
    covers: {
      "core_001_base": "ef9ffb9ac8bd1a2e79a4044065b0722b156cfa31297daf2d13a4cf3131cca8e3",
      "core_005_store_meta_links_outbox": "a07058c2bfe1db15778461044cd223893b0f7aebfa28e3e26861a8001b5f0376",
      "core_003_sessions": "cde212aa76aede0bca8826f7e228de0e8a68130aea775d0350cda574d4c01aaa",
      "core_002_roles": "47362a558d56c41672c487062eb080b5de5279f0903b148302e04254ee22d9ae",
      "core_004_roles_department": "be44eee50b65a556d64e97f9bbc5465eeb3bef81eebcf621f4e4cb04274e22ff",
      "core_006_email_identity": "725044548f2d0f65864aa32f2352ef1a8084adcf7a41bda3bf84032e87af5b2b",
      "prov_002_key_registry": "76ef08de79947f44bf4af63d4367615c31136d0c3d01aa237902955157e8b33c",
      "identity_001": "43329bd2b7a29bc22298c2f35c6d8717cb281bec00a8cfb884d1d4627ad11d98",
      "identity_002": "0fa008258d920ea6f2728a72b2783d0a0b13b01e874e8d9aa511e92601fc7b95",
      "identity_003_otp_purpose_enrolments": "d79ffa39e2f70f61ac45630a1f1edce55328b9b82e1c7b9e2a1964bb74f7d949",
      "prov_001_sms_ledger": "b41aa8e9a504cd236b47dac68af3dad6e2898f2ebb6b50af0f28853f40d7d6cf",
      "identity_004_enrolment_rechecks": "8263fdaaccca14625508418e5d33600e5bbde995b5ca7ef9f143c431f46a159c",
      "households_001": "e57a4e61b42e27d14d9849a039fdd38a4ccd08180722799f291b932972f2a4bb",
      "households_002_single_pin": "75c50af6d3327ad223f56fac328bc2f5f36706085628a749bd660476771881fd",
      "households_003_caps_transfer": "d0eb6aff9358ff483a7d844f8a2044d69f36dc40cee940384b178b712c9cd3c0",
      "issues_identity_001_officer_role": "7cb0a26e992c09e536cfcfbaf545ae67d13bb80925c86d78487de0b673880113",
      "survey_cred_001_idem": "2a5f75324dc887289be9d5b18ae14f805a784e54e7a399031bdb4b87680ee594",
      "admin_001_mfa_requests": "1b6f6a6aa3a25f212587766d42c8329c9a5d6f846191d6c70a8745f7ef3920ae",
      "notify_001_core": "b21527782542a8cebad46a861c4a3a25dd36ea342b4f2270c03a8dbc4418ab9c",
      "notify_002_email_channel": "68635127d5397eaa604c3fab58fddab04f7502bc51313347d7c6cec810aa708f",
      "officers_001_application": "b941edb47aa4901cb4830d2f0fcd1ffb31ce265ff8e398355606a8e3030199bc",
      "officers_002_email_confirm": "93a125a7d6ff2b0f36928bef6c0af32c6a37325ff3175b6de91a8e2a291c5a12",
      "vcast_001_core": "f4ed1c1e4be9ff0e7a75b24483b94588d8accc2a5764802ce0d513de22b51c49",
      "vcast_002_library_windows": "33746b26645698f1a1ed041048e4eeabb36a1261370a1679bdb68984d808c2c8",
      "mhub_001_core": "9dc6df706504a061f2486c199f89dd3758d7d00557c4a204391b2955748e9312",
      "mhub_002_candidates": "bf2c761cd85a66275554d9fe055756993bdcd09f66528ce5e03b84e9a949b297",
      "mhub_003_telugu_candidates": "6d3101a8e2531236ae5540072dfc6641fa11a778a753b2a252e135694c4e0048",
      "mhub_004_google_news_candidates": "7ee6b85b6ad8f66b6f85c47b4b02581a255965c41d0e4aab7b49d93472ae7d71",
      "mhub_005_telugu_youtube_candidates": "873f7af715aa16daed9bf9f10a42faf0b343424956ce06f4549d869cbf8ad5b0",
      "mhub_006_live_candidates": "5cd665040abba8bf5c6522e583ea9c689399ef0557595cb16e19e2212dfa4baf",
      "mhub_007_news_feed_candidates": "f61be3cb6863a9528719bb07473a792e83656af79680852954bcf63ff9743104",
      "mhub_008_video_channel_candidates": "9aa658e5ad3dc79be0dbd0edeb29acc657e6c3a267e4db5970791b04288190c1",
      "mhub_009_more_live_candidates": "50943c185e51cb67e0578a70501e26b98f4ea576b71081081db8bbe915f1feb2",
      "mhub_010_more_feed_candidates": "4c70c2c0d21af528ba1a67fe15fb3cda24facb9008b510e521728374bd22e15b",
      "mhub_011_more_video_candidates": "9b5721b795de3cfb099adaff845991bc96d89d7ca36897a1280a391aad224e6d",
      "mhub_012_abn_live_video": "8b65a2145018d4382de36232f22d2f7408a0624960991838fd8c8796e1191bbc",
      "mhub_013_feeds": "145caf793f2189cad848f04c5582efb523914a690d7a6bc2462440967991b6c6",
      "mhub_014_live_video_links": "30d1ad895b8ee473fd20214b988871b5b390cc6670cac31a98d6d2fe1e169c68",
      "mhub_015_abc_live_video": "f69ba18c77332768bf1c18d09626e25638d64e4fd5f65687aaa6f13d4d1cdb91",
      "people_001_requests": "9c8284ca64483a7d03f9571e4e4eb808a839957d44245a351bac3c207176355a",
      "photo_submissions_001": "0781da80641323e7ae737e64f315325be91bf457601d8db486e252ad9147a285",
    },
  },
  issues: {
    mysqlSha256: "c2bb72f3c1b5c8b3a461716a1c230631ad33fc9298df154408b119e3c3e47ff1",
    covers: {
      "issues_media_001": "d1f417ac1baad5a5419d4dbfdb260dd4decb4030e60d5930d70c7a72c8de8c41",
      "geo_001": "f00acce44137cb27753a572113de27f063648075b1cbd6c2bc43640a619aaeee",
      "channels_ivr_call_001": "f44d474d0ec9836848a79fe4dbb38337a520bb3bd30577aafa00596c6cf5c656",
      "issues_001": "e8b17a86d2ce2e4161b2ab4073ab32d11283a2f7f0174267542b9fd3a9f9101b",
      "issues_002": "9596f45bf2700b58f5c340f197244115f0aa8780a5b36b0102f69adb797df5b9",
      "issues_003": "ddc2b34f963d81f8922ade9b447488bc738f540265076095d2effb0235a1b1d9",
      "issues_004_channel": "9d13bcdb0ce6ea5eca99d468f0441b83289e6bfc3f4a357201b14355e16bd0be",
      "issues_005_read_indexes": "dee4549c10b4382bd369fecf76b0c3d2bb0d941d91e27c55a64b8338d41f6f6b",
      "representatives_001_reply": "89e9c8898ab4d08646b469ca3790c1fc2e9705c0d863ab91c2f5bb029a64679e",
      "issues_eci_001_board": "d35efe54debc9de642cd80e715147fbaec30b6293441f9513ce8c2d1b3b8a265",
      "assisted_001": "3ba2fe7d8fd9d746cd04d58934575a0c48552e18d1e4b57038f531edcd8d2cf2",
      "assisted_002": "8f43d0e95f19a212ff2b54379441a2166e0f14ebd98f5619f981720297bd0b06",
    },
  },
  survey: {
    mysqlSha256: "3923a8b0c349aa63afd5aaca0b80c668d18f24e8aa166eb785afa21c9bce13cb",
    covers: {
      "survey_000_init": "cdebb6ac1c8d31bf99c11e29729b4a363b9e7bbbba133ce3c854078c37d60759",
      "survey_002_locks": "2a98525549997498062a252a694bcdd738bb912907f9445b4b51336ec115f464",
      "survey_001_registry": "fd302aa4d55ab7aada066589047e0c405a21df25c7a3b9b0fb1d4f54dbdfd4d0",
      "survey_001_responses": "b9e5b6db78faf238ddc3a91ec5c85b4703392e7ce790b09341ebf5f1d224b372",
      "survey_003_response_survey_index": "b902032dd9bdca135c79b79e483c6b84ee6e4071daca73397768b141ae4eb83c",
      "survey-results-001-budget": "1d11bfd99e91d3418055f7cc597ffad8ee2a7a0934ccbec4fd20ebfccd13f1dd",
      "survey-results-001": "f94b1b7133b52ff73276d4e6960b7201476cd4a07fff7d94cd7cd3625644e770",
      "consult_001_registry": "68f5cbd03e932bd145820a2de016b99e3e1ee583cf6a1e9cb959cfc8d18a985a",
      "consult_002_audio_files": "20b2e03dbbcb574d75e0cbdddd605b2d16ae50a36a96aba5409f59199889c3b3",
      "bpoll_001_core": "e8d953b92c8917987492560c4452ff465fce63c1fc53b24c42e26f0dd66e9de7",
    },
  },
  audit: {
    mysqlSha256: "542c86731c55e5b9194d7e58753807073f80081d0c0a49ef2010e9da84e673d5",
    covers: {
      "core_audit_001_log": "0da681039c2783132e79c90a0ece1c770b0c285c64387e383233966a217bf1cf",
    },
  },
};

/** The numbered MySQL migrations of one store that follow its baseline. */
export function upgradeMigrations(store: UpgradeStore): Migration[] {
  return UPGRADES[store].flatMap((u, i) => {
    const id = `${store}_mysql_${String(i + 2).padStart(3, "0")}_${u.sqlite}`;
    const out: Migration[] = [];
    if (u.schema) out.push({ id, sql: { mysql: u.schema } });
    if (u.rows) out.push({ id: id + "_rows", sql: { mysql: u.rows.join(";\n") }, rows: u.rows });
    return out;
  });
}

/** What the `migrations` table of a switched store must hold for this release. Uses the pinned baseline checksum, so it reads no file. */
export const expectedMigrations = (store: Exclude<UpgradeStore, "audit">): { id: string; checksum: string }[] => [
  { id: BASELINE_ID[store], checksum: BASELINE[store].mysqlSha256 },
  ...upgradeMigrations(store).map((m) => ({ id: m.id, checksum: checksumOf((m.sql as { mysql: string }).mysql) })),
];
