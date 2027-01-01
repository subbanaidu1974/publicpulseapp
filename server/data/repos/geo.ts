import type { Db } from "../types";

/**
 * Administrative geography, hamlets and village-constituency links on the data layer (S-251). Same SQL on SQLite and MySQL 8.4.
 * Rows are valid for a date range: valid_from <= day < valid_to (null = open).
 */
export interface UnitRow { lgd_code: string; level: string; name_en: string; name_te: string | null; parent_lgd: string | null; valid_from: string; valid_to: string | null }
export interface HamletRecord { id: string; name_en: string; name_te: string | null; village_lgd: string; reviewed: number }
export interface GeoRows {
  units: UnitRow[];
  hamlets: Omit<HamletRecord, "reviewed">[];
  links: { village_lgd: string; constituency_lgd: string; valid_from: string; valid_to: string | null }[];
}

const VALID = "valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)";
const fix = (r: HamletRecord): HamletRecord => ({ ...r, reviewed: Number(r.reviewed) });
const lim = (n: number) => Math.max(0, Math.floor(n));

export class GeoStore {
  constructor(private db: Db) {}

  async countUnits(): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM admin_unit"))!.c); }
  unit(lgd: string, day: string): Promise<UnitRow | undefined> {
    return this.db.get<UnitRow>(`SELECT * FROM admin_unit WHERE lgd_code = ? AND ${VALID} ORDER BY valid_from DESC LIMIT 1`, [lgd, day, day]);
  }
  async constituencyCodes(village: string, day: string): Promise<string[]> {
    return (await this.db.all<{ constituency_lgd: string }>(`SELECT constituency_lgd FROM village_constituency WHERE village_lgd = ? AND ${VALID}`, [village, day, day])).map((r) => r.constituency_lgd);
  }
  // Scope dashboards (S-250): the unit tree and the reach of a grant. All rows are those valid on `day`.
  /** Every unit, for reports that roll many places up at once (one read instead of one per place). */
  allUnits(day: string): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT * FROM admin_unit WHERE ${VALID} ORDER BY valid_from`, [day, day]);
  }
  /** Every unit of one level, by English name. */
  unitsAtLevel(level: string, day: string, limit: number): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT * FROM admin_unit WHERE level = ? AND ${VALID} ORDER BY name_en LIMIT ${lim(limit)}`, [level, day, day]);
  }
  /** Direct children in the picker tree: constituencies hang under their district in the data but the picker walks district, mandal, village. */
  childrenOf(parent: string, day: string, limit: number): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT * FROM admin_unit WHERE parent_lgd = ? AND level <> 'constituency' AND ${VALID} ORDER BY name_en LIMIT ${lim(limit)}`, [parent, day, day]);
  }
  async hasChildren(parent: string, day: string): Promise<boolean> {
    return !!(await this.db.get<{ x: number }>(`SELECT 1 AS x FROM admin_unit WHERE parent_lgd = ? AND ${VALID} LIMIT 1`, [parent, day, day]));
  }
  rootStates(day: string): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT * FROM admin_unit WHERE parent_lgd IS NULL AND level = 'state' AND ${VALID} ORDER BY name_en`, [day, day]);
  }
  /** The villages linked to a constituency. */
  villagesOfConstituency(constituency: string, day: string, limit: number): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT v.* FROM village_constituency vc JOIN admin_unit v ON v.lgd_code = vc.village_lgd AND v.level = 'village'
      WHERE vc.constituency_lgd = ? AND vc.valid_from <= ? AND (vc.valid_to IS NULL OR vc.valid_to > ?) AND v.valid_from <= ? AND (v.valid_to IS NULL OR v.valid_to > ?) LIMIT ${lim(limit)}`, [constituency, day, day, day, day]);
  }
  /** The constituencies that hold at least one village of the mandal. */
  async constituenciesOfMandal(mandal: string, day: string): Promise<string[]> {
    return (await this.db.all<{ c: string }>(`SELECT DISTINCT vc.constituency_lgd AS c FROM admin_unit v JOIN village_constituency vc ON vc.village_lgd = v.lgd_code
      WHERE v.parent_lgd = ? AND v.valid_from <= ? AND (v.valid_to IS NULL OR v.valid_to > ?) AND vc.valid_from <= ? AND (vc.valid_to IS NULL OR vc.valid_to > ?)`, [mandal, day, day, day, day])).map((r) => r.c);
  }
  /** The districts (through the mandal) whose villages the constituency holds. */
  async districtsOfConstituency(constituency: string, day: string): Promise<string[]> {
    return (await this.db.all<{ d: string | null }>(`SELECT DISTINCT COALESCE(m.parent_lgd, v.parent_lgd) AS d FROM village_constituency vc JOIN admin_unit v ON v.lgd_code = vc.village_lgd
      LEFT JOIN admin_unit m ON m.lgd_code = v.parent_lgd AND m.level = 'mandal'
      WHERE vc.constituency_lgd = ? AND vc.valid_from <= ? AND (vc.valid_to IS NULL OR vc.valid_to > ?) AND v.valid_from <= ? AND (v.valid_to IS NULL OR v.valid_to > ?) LIMIT 200`, [constituency, day, day, day, day]))
      .map((r) => r.d).filter((d): d is string => !!d);
  }
  /** Reviewed hamlets whose name contains the term (English without case, Telugu as written). */
  async searchHamlets(likeLower: string, like: string, limit: number): Promise<HamletRecord[]> {
    return (await this.db.all<HamletRecord>(`SELECT * FROM hamlet WHERE reviewed = 1 AND (lower(name_en) LIKE ? OR name_te LIKE ?) ORDER BY id LIMIT ${lim(limit)}`, [likeLower, like])).map(fix);
  }
  searchVillages(likeLower: string, like: string, day: string, limit: number): Promise<UnitRow[]> {
    return this.db.all<UnitRow>(`SELECT * FROM admin_unit WHERE level = 'village' AND ${VALID} AND (lower(name_en) LIKE ? OR name_te LIKE ?) ORDER BY lgd_code LIMIT ${lim(limit)}`, [day, day, likeLower, like]);
  }
  /** Every hamlet name of a village, reviewed or not (the moderation rules treat them as known place names). */
  hamletNames(village: string): Promise<{ name_en: string; name_te: string | null }[]> {
    return this.db.all<{ name_en: string; name_te: string | null }>("SELECT name_en, name_te FROM hamlet WHERE village_lgd = ?", [village]);
  }
  async countHamlets(reviewed: number): Promise<number> { return Number((await this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM hamlet WHERE reviewed = ?", [reviewed]))!.c); }
  async hamlets(reviewed: number, limit: number, offset: number): Promise<HamletRecord[]> {
    return (await this.db.all<HamletRecord>(`SELECT * FROM hamlet WHERE reviewed = ? ORDER BY id LIMIT ${lim(limit)} OFFSET ${lim(offset)}`, [reviewed])).map(fix);
  }
  /** Records a reviewer's decision; returns the row as it was before, or undefined when there is no such hamlet. */
  review(id: string, reviewed: number): Promise<HamletRecord | undefined> {
    return this.db.tx(async (t) => {
      const cur = await t.get<HamletRecord>(t.forUpdate("SELECT * FROM hamlet WHERE id = ?"), [id]);
      if (!cur) return undefined;
      await t.run("UPDATE hamlet SET reviewed = ? WHERE id = ?", [reviewed, id]);
      return fix(cur);
    });
  }
  /** Loads a dataset in one transaction. A hamlet already there keeps its review decision. */
  importRows(d: GeoRows, newHamletsReviewed: 0 | 1): Promise<void> {
    return this.db.tx(async (t) => {
      for (const u of d.units) await t.upsert("admin_unit", { ...u }, ["lgd_code", "valid_from"]);
      for (const h of d.hamlets) await t.upsert("hamlet", { ...h, reviewed: newHamletsReviewed }, ["id"], ["name_en", "name_te", "village_lgd"]);
      for (const l of d.links) await t.upsert("village_constituency", { ...l }, ["village_lgd", "constituency_lgd", "valid_from"]);
    });
  }
}
