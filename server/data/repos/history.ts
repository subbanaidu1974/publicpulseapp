import type { Migration } from "../migrate";
import type { Db, Param } from "../types";

/**
 * The history store on the data layer (S-254): schema for both engines and every query. Public data only. dataset_revisions and
 * manual_corrections are append-only on both engines (triggers). The SQLite text uses IF NOT EXISTS, so a history.db built before this
 * port is taken over as it is. Columns that are reserved words in MySQL are written with backticks, which SQLite accepts too.
 */
export const HISTORY_SCHEMA_VERSION = 1;
export const HISTORY_TABLES = ["history_meta", "dataset_revisions", "manual_corrections", "office_holders", "elections", "constituencies", "results", "parties", "party_alliances", "by_elections", "party_switches"] as const;

const SQLITE = `
CREATE TABLE IF NOT EXISTS history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO history_meta (key, value) VALUES ('schema_version', '${HISTORY_SCHEMA_VERSION}');
CREATE TABLE IF NOT EXISTS dataset_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, dataset TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
  row_count INTEGER, source TEXT, licence TEXT, provenance TEXT, as_of TEXT, trigger TEXT NOT NULL, created_at TEXT NOT NULL,
  previous_revision_id INTEGER REFERENCES dataset_revisions(id), diff_summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rev_dataset ON dataset_revisions(dataset, id);
CREATE TRIGGER IF NOT EXISTS dataset_revisions_no_update BEFORE UPDATE ON dataset_revisions BEGIN SELECT RAISE(ABORT, 'dataset_revisions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS dataset_revisions_no_delete BEFORE DELETE ON dataset_revisions BEGIN SELECT RAISE(ABORT, 'dataset_revisions is append-only'); END;
CREATE TABLE IF NOT EXISTS manual_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, table_name TEXT NOT NULL, record_key TEXT NOT NULL,
  field TEXT NOT NULL, old_value TEXT, new_value TEXT, reason TEXT NOT NULL, source_url TEXT
);
CREATE TRIGGER IF NOT EXISTS manual_corrections_no_update BEFORE UPDATE ON manual_corrections BEGIN SELECT RAISE(ABORT, 'manual_corrections is append-only'); END;
CREATE TRIGGER IF NOT EXISTS manual_corrections_no_delete BEFORE DELETE ON manual_corrections BEGIN SELECT RAISE(ABORT, 'manual_corrections is append-only'); END;
CREATE TABLE IF NOT EXISTS office_holders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, slot_id TEXT NOT NULL, state TEXT NOT NULL, role TEXT NOT NULL, person TEXT NOT NULL, party TEXT,
  constituency TEXT, start_date TEXT NOT NULL, end_date TEXT, current INTEGER NOT NULL DEFAULT 1, confidence TEXT, wikidata TEXT,
  sources TEXT NOT NULL, first_revision_id INTEGER, last_revision_id INTEGER, UNIQUE (slot_id, person, start_date)
);
CREATE INDEX IF NOT EXISTS idx_oh_dates ON office_holders(start_date, end_date);
CREATE TABLE IF NOT EXISTS elections (id TEXT PRIMARY KEY, state TEXT NOT NULL, year INTEGER NOT NULL, type TEXT NOT NULL, boundary_version TEXT,
  comparability TEXT, provenance TEXT, seats INTEGER NOT NULL, rows INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS constituencies (state TEXT NOT NULL, type TEXT NOT NULL, ac_no INTEGER NOT NULL, boundary_version TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY (state, type, ac_no, boundary_version));
CREATE TABLE IF NOT EXISTS results (election_id TEXT NOT NULL REFERENCES elections(id), ac_no INTEGER NOT NULL, ac_name TEXT, candidate TEXT NOT NULL,
  party TEXT, party_code TEXT, votes INTEGER NOT NULL, position INTEGER, share_pct REAL, is_nota INTEGER NOT NULL DEFAULT 0, margin INTEGER,
  valid_votes INTEGER, electors INTEGER);
CREATE INDEX IF NOT EXISTS idx_results_seat ON results(election_id, ac_no);
CREATE INDEX IF NOT EXISTS idx_results_party ON results(party_code, election_id);
CREATE TABLE IF NOT EXISTS parties (code TEXT PRIMARY KEY, name_en TEXT, name_te TEXT, color TEXT, founded_year INTEGER, wikidata TEXT);
CREATE TABLE IF NOT EXISTS party_alliances (election_id TEXT NOT NULL, alliance TEXT NOT NULL, party_code TEXT NOT NULL, kind TEXT, confidence TEXT, sources TEXT);
CREATE INDEX IF NOT EXISTS idx_alliance_party ON party_alliances(party_code, election_id);
CREATE TABLE IF NOT EXISTS by_elections (id TEXT PRIMARY KEY, state TEXT, type TEXT, ac_no INTEGER, seat TEXT, date TEXT, kind TEXT, cause TEXT, winner TEXT,
  party TEXT, margin INTEGER, margin_pct REAL, valid_votes INTEGER, electors INTEGER, turnout_pct REAL, verified INTEGER, sources TEXT);
CREATE TABLE IF NOT EXISTS party_switches (id TEXT PRIMARY KEY, person TEXT NOT NULL, state TEXT, type TEXT, ac_no INTEGER, constituency TEXT,
  from_party TEXT, to_party TEXT, date TEXT, status TEXT, verified INTEGER, sources TEXT);
`;

const key = (n = 190) => `VARCHAR(${n}) COLLATE utf8mb4_bin`;
const text = "MEDIUMTEXT COLLATE utf8mb4_bin";
const end = ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;";
const appendOnly = (table: string) => ["update", "delete"].map((e) =>
  `CREATE TRIGGER IF NOT EXISTS ${table}_no_${e} BEFORE ${e.toUpperCase()} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only';`).join("\n");

const MYSQL = `
CREATE TABLE IF NOT EXISTS history_meta (\`key\` ${key()} NOT NULL PRIMARY KEY, value ${text} NOT NULL${end}
INSERT IGNORE INTO history_meta (\`key\`, value) VALUES ('schema_version', '${HISTORY_SCHEMA_VERSION}');
CREATE TABLE IF NOT EXISTS dataset_revisions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, dataset ${key()} NOT NULL, path ${text} NOT NULL, sha256 ${key(64)} NOT NULL, bytes BIGINT NOT NULL,
  row_count BIGINT, source ${text}, licence ${text}, provenance ${text}, as_of ${key()}, \`trigger\` ${key()} NOT NULL, created_at ${key(24)} NOT NULL,
  previous_revision_id BIGINT, diff_summary ${text} NOT NULL,
  KEY idx_rev_dataset (dataset, id), FOREIGN KEY (previous_revision_id) REFERENCES dataset_revisions (id)${end}
${appendOnly("dataset_revisions")}
CREATE TABLE IF NOT EXISTS manual_corrections (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, at ${key(24)} NOT NULL, actor ${text} NOT NULL, table_name ${text} NOT NULL, record_key ${text} NOT NULL,
  field ${text} NOT NULL, old_value ${text}, new_value ${text}, reason ${text} NOT NULL, source_url ${text}${end}
${appendOnly("manual_corrections")}
CREATE TABLE IF NOT EXISTS office_holders (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, slot_id ${key()} NOT NULL, state ${key(16)} NOT NULL, role ${text} NOT NULL, person ${key()} NOT NULL, party ${text},
  constituency ${text}, start_date ${key(32)} NOT NULL, end_date ${key(32)}, current BIGINT NOT NULL DEFAULT 1, confidence ${text}, wikidata ${text},
  sources ${text} NOT NULL, first_revision_id BIGINT, last_revision_id BIGINT,
  UNIQUE KEY (slot_id, person, start_date), KEY idx_oh_dates (start_date, end_date)${end}
CREATE TABLE IF NOT EXISTS elections (id ${key()} NOT NULL PRIMARY KEY, state ${key(16)} NOT NULL, year BIGINT NOT NULL, type ${key(32)} NOT NULL, boundary_version ${key()},
  comparability ${text}, provenance ${text}, seats BIGINT NOT NULL, \`rows\` BIGINT NOT NULL${end}
CREATE TABLE IF NOT EXISTS constituencies (state ${key(16)} NOT NULL, type ${key(32)} NOT NULL, ac_no BIGINT NOT NULL, boundary_version ${key()} NOT NULL, name ${text} NOT NULL,
  PRIMARY KEY (state, type, ac_no, boundary_version)${end}
CREATE TABLE IF NOT EXISTS results (election_id ${key()} NOT NULL, ac_no BIGINT NOT NULL, ac_name ${text}, candidate ${text} NOT NULL,
  party ${text}, party_code ${key()}, votes BIGINT NOT NULL, position BIGINT, share_pct DOUBLE, is_nota BIGINT NOT NULL DEFAULT 0, margin BIGINT,
  valid_votes BIGINT, electors BIGINT,
  KEY idx_results_seat (election_id, ac_no), KEY idx_results_party (party_code, election_id), FOREIGN KEY (election_id) REFERENCES elections (id)${end}
CREATE TABLE IF NOT EXISTS parties (code ${key()} NOT NULL PRIMARY KEY, name_en ${text}, name_te ${text}, color ${text}, founded_year BIGINT, wikidata ${text}${end}
CREATE TABLE IF NOT EXISTS party_alliances (election_id ${key()} NOT NULL, alliance ${text} NOT NULL, party_code ${key()} NOT NULL, kind ${text}, confidence ${text}, sources ${text},
  KEY idx_alliance_party (party_code, election_id)${end}
CREATE TABLE IF NOT EXISTS by_elections (id ${key()} NOT NULL PRIMARY KEY, state ${text}, type ${text}, ac_no BIGINT, seat ${text}, date ${text}, kind ${text}, cause ${text}, winner ${text},
  party ${text}, margin BIGINT, margin_pct DOUBLE, valid_votes BIGINT, electors BIGINT, turnout_pct DOUBLE, verified BIGINT, sources ${text}${end}
CREATE TABLE IF NOT EXISTS party_switches (id ${key()} NOT NULL PRIMARY KEY, person ${text} NOT NULL, state ${text}, type ${text}, ac_no BIGINT, constituency ${text},
  from_party ${text}, to_party ${text}, date ${text}, status ${text}, verified BIGINT, sources ${text}${end}
`;

export const historyMigrations = (): Migration[] => [{ id: "history_001_core", sql: { sqlite: SQLITE, mysql: MYSQL } }];

type Rec = Record<string, unknown>;
export interface LatestRevision { id: number; sha256: string; row_count: number | null }
export interface NewRevision {
  dataset: string; path: string; sha256: string; bytes: number; row_count: number | null; source: string | null; licence: string | null; provenance: string | null;
  as_of: string | null; trigger: string; created_at: string; previous_revision_id: number | null; diff_summary: string;
}
export interface NewCorrection { at: string; actor: string; table_name: string; record_key: string; field: string; old_value: string | null; new_value: string | null; reason: string; source_url: string | null }
export interface HolderValues { party: string | null; constituency: string | null; confidence: string | null; wikidata: string | null; sources: string }

const quote = (c: string) => "`" + c + "`";

export class HistoryStore {
  constructor(private db: Db) {}

  async meta(name: string): Promise<string | undefined> { return (await this.db.get<{ value: string }>("SELECT value FROM history_meta WHERE `key` = ?", [name]))?.value; }
  async setMeta(name: string, value: string): Promise<void> {
    if (!(await this.db.run("UPDATE history_meta SET value = ? WHERE `key` = ?", [value, name])).changes) await this.db.run("INSERT INTO history_meta (`key`, value) VALUES (?, ?)", [name, value]);
  }
  /** Held until the surrounding transaction ends, so two builds never interleave. Call it first in the transaction. */
  async lockBuild(): Promise<void> { await this.db.get(this.db.forUpdate("SELECT value FROM history_meta WHERE `key` = 'schema_version'")); }

  /** Insert many rows in a few statements. Table and column names come from this repository's callers, never from data. */
  async insertRows(table: (typeof HISTORY_TABLES)[number], cols: string[], rows: Param[][], batch = 200): Promise<void> {
    const one = "(" + cols.map(() => "?").join(",") + ")";
    for (let i = 0; i < rows.length; i += batch) {
      const part = rows.slice(i, i + batch);
      await this.db.run(`INSERT INTO ${table} (${cols.map(quote).join(",")}) VALUES ${part.map(() => one).join(",")}`, part.flat());
    }
  }
  /** Empty the projection tables (children first). Inside the build transaction, so readers keep seeing the previous projection until commit. */
  async clearProjections(): Promise<void> {
    for (const t of ["results", "elections", "constituencies", "parties", "party_alliances", "by_elections", "party_switches"]) await this.db.run(`DELETE FROM ${t}`);
  }
  async count(table: (typeof HISTORY_TABLES)[number]): Promise<number> { return Number((await this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n); }

  latestRevision(dataset: string): Promise<LatestRevision | undefined> { return this.db.get<LatestRevision>("SELECT id, sha256, row_count FROM dataset_revisions WHERE dataset = ? ORDER BY id DESC LIMIT 1", [dataset]); }
  async addRevision(r: NewRevision): Promise<number> {
    const cols = Object.keys(r);
    return (await this.db.run(`INSERT INTO dataset_revisions (${cols.map(quote).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, cols.map((c) => r[c as keyof NewRevision]))).lastId!;
  }
  async addCorrection(c: NewCorrection): Promise<number> {
    const cols = Object.keys(c);
    return (await this.db.run(`INSERT INTO manual_corrections (${cols.map(quote).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, cols.map((k) => c[k as keyof NewCorrection]))).lastId!;
  }

  currentHolders(slot: string): Promise<{ id: number; person: string; start_date: string }[]> { return this.db.all("SELECT id, person, start_date FROM office_holders WHERE slot_id = ? AND current = 1 ORDER BY id", [slot]); }
  holder(slot: string, person: string, start: string): Promise<{ id: number; current: number } | undefined> { return this.db.get("SELECT id, current FROM office_holders WHERE slot_id = ? AND person = ? AND start_date = ?", [slot, person, start]); }
  async closeHolder(id: number, endDate: string, revisionId: number | null): Promise<void> { await this.db.run("UPDATE office_holders SET end_date = ?, current = 0, last_revision_id = COALESCE(?, last_revision_id) WHERE id = ?", [endDate, revisionId, id]); }
  async refreshHolder(id: number, v: HolderValues, revisionId: number | null): Promise<void> {
    await this.db.run("UPDATE office_holders SET party = ?, constituency = ?, confidence = ?, wikidata = ?, sources = ?, last_revision_id = COALESCE(?, last_revision_id) WHERE id = ?", [v.party, v.constituency, v.confidence, v.wikidata, v.sources, revisionId, id]);
  }
  async addHolder(slot: string, state: string, role: string, person: string, start: string, v: HolderValues, revisionId: number | null): Promise<void> {
    await this.insertRows("office_holders", ["slot_id", "state", "role", "person", "party", "constituency", "start_date", "confidence", "wikidata", "sources", "first_revision_id", "last_revision_id"],
      [[slot, state, role, person, v.party, v.constituency, start, v.confidence, v.wikidata, v.sources, revisionId, revisionId]]);
  }
  currentSlots(): Promise<{ id: number; slot_id: string }[]> { return this.db.all("SELECT id, slot_id FROM office_holders WHERE current = 1 ORDER BY id"); }
  async retireHolder(id: number): Promise<void> { await this.db.run("UPDATE office_holders SET current = 0 WHERE id = ?", [id]); }

  // ---- reads of the public history API ----
  latestPerDataset(): Promise<Rec[]> { return this.db.all("SELECT r.* FROM dataset_revisions r JOIN (SELECT dataset, MAX(id) AS id FROM dataset_revisions GROUP BY dataset) m ON m.id = r.id ORDER BY r.dataset"); }
  revisions(dataset: string | null, limit: number): Promise<Rec[]> {
    return dataset ? this.db.all("SELECT * FROM dataset_revisions WHERE dataset = ? ORDER BY id DESC LIMIT ?", [dataset, limit]) : this.db.all("SELECT * FROM dataset_revisions ORDER BY id DESC LIMIT ?", [limit]);
  }
  elections(state: string | null, type: string | null): Promise<Rec[]> {
    return this.db.all("SELECT id, state, year, type, boundary_version AS boundaryVersion, comparability, seats FROM elections WHERE (? IS NULL OR state = ?) AND (? IS NULL OR type = ?) ORDER BY year, state, type", [state, state, type, type]);
  }
  seatNames(state: string, type: string, acNo: number): Promise<Rec[]> { return this.db.all("SELECT boundary_version AS boundaryVersion, name FROM constituencies WHERE state = ? AND type = ? AND ac_no = ? ORDER BY boundary_version", [state, type, acNo]); }
  electionsOf(state: string, type: string): Promise<{ id: string; year: number; boundaryVersion: string | null; comparability: string | null }[]> {
    return this.db.all("SELECT id, year, boundary_version AS boundaryVersion, comparability FROM elections WHERE state = ? AND type = ? ORDER BY year", [state, type]);
  }
  seatResults(electionId: string, acNo: number): Promise<Rec[]> {
    return this.db.all("SELECT candidate, party, party_code AS partyCode, votes, position, share_pct AS sharePct, is_nota AS isNota, margin, valid_votes AS validVotes, electors, ac_name AS acName FROM results WHERE election_id = ? AND ac_no = ? ORDER BY position, votes DESC", [electionId, acNo]);
  }
  holdersOn(asOf: string, state: string | null, role: string | null): Promise<Rec[]> {
    return this.db.all("SELECT slot_id, state, role, person, party, constituency, start_date, end_date, current, confidence, sources FROM office_holders WHERE start_date <= ? AND ((end_date IS NULL AND current = 1) OR end_date > ?) AND (? IS NULL OR state = ?) AND (? IS NULL OR role = ?) ORDER BY state, role, person", [asOf, asOf, state, state, role, role]);
  }
  party(code: string): Promise<Rec | undefined> { return this.db.get("SELECT code, name_en AS nameEn, name_te AS nameTe FROM parties WHERE code = ?", [code]); }
  seatsOverTime(code: string, state: string | null, type: string | null): Promise<Rec[]> {
    return this.db.all(`SELECT e.id AS electionId, e.state, e.year, e.type, e.boundary_version AS boundaryVersion, e.seats AS totalSeats,
        SUM(CASE WHEN r.position = 1 THEN 1 ELSE 0 END) AS seatsWon, COUNT(*) AS seatsContested, SUM(r.votes) AS votes,
        (SELECT GROUP_CONCAT(DISTINCT a.alliance) FROM party_alliances a WHERE a.election_id = e.id AND a.party_code = ?) AS alliance
      FROM results r JOIN elections e ON e.id = r.election_id
      WHERE r.party_code = ? AND (? IS NULL OR e.state = ?) AND (? IS NULL OR e.type = ?)
      GROUP BY e.id ORDER BY e.year, e.state, e.type`, [code, code, state, state, type, type]);
  }
}
