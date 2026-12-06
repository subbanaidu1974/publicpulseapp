import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { issuesSqliteObjects } from "../../scripts/issues-schema-lib";
import { MysqlDb, migrate, parseMysqlUrl, SqliteDb, type Db } from "../../server/data";
import { GeoStore, type GeoRows } from "../../server/data/repos/geo";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";
import { ancestorsAsync, importGeoAsync, villageConstituenciesAsync } from "../../server/civic/geo/service";

/** Geography on the data layer (S-251). SQLite and, with MYSQL_TEST_URL, MySQL 8.4. Names are made up for the test. */
const data: GeoRows = {
  units: [
    { lgd_code: "S", level: "state", name_en: "Teststate", name_te: "టెస్ట్", parent_lgd: null, valid_from: "2000-01-01", valid_to: null },
    { lgd_code: "V", level: "village", name_en: "Alpha Village", name_te: "ఆల్ఫా", parent_lgd: "S", valid_from: "2000-01-01", valid_to: "2020-01-01" },
    { lgd_code: "V", level: "village", name_en: "Alpha Renamed", name_te: "ఆల్ఫా", parent_lgd: "S", valid_from: "2020-01-01", valid_to: null },
    { lgd_code: "C", level: "constituency", name_en: "Seat", name_te: null, parent_lgd: "S", valid_from: "2000-01-01", valid_to: null },
  ],
  hamlets: [{ id: "H1", name_en: "Beta Palem", name_te: "బీటా", village_lgd: "V" }, { id: "H2", name_en: "Gamma Palem", name_te: null, village_lgd: "V" }],
  links: [{ village_lgd: "V", constituency_lgd: "C", valid_from: "2000-01-01", valid_to: null }],
};

function suite(label: string, make: () => Promise<{ db: Db; done: () => Promise<void> }>): void {
  describe(`geography repository on ${label} @E2E-323`, { timeout: 60_000 }, () => {
    const on = async (fn: (s: GeoStore, db: Db) => Promise<void>) => { const h = await make(); try { await fn(new GeoStore(h.db), h.db); } finally { await h.done(); } };

    it("reads a unit as of a date (valid_to is exclusive), chains to the state and lists the village's constituencies", () => on(async (s, db) => {
      await s.importRows(data, 0);
      expect((await s.unit("V", "2019-12-31"))!.name_en).toBe("Alpha Village");
      expect((await s.unit("V", "2020-01-01"))!.name_en).toBe("Alpha Renamed");
      expect(await s.unit("V", "1999-01-01")).toBeUndefined();
      expect((await ancestorsAsync("V", "2026-01-01", db)).map((u) => u.lgd)).toEqual(["V", "S"]);
      expect((await villageConstituenciesAsync("V", "2026-01-01", db)).map((u) => u.lgd)).toEqual(["C"]);
    }));

    it("a re-import updates names and keeps a hamlet's review decision; unreviewed hamlets stay out of search", () => on(async (s) => {
      await s.importRows(data, 0);
      expect(await s.searchHamlets("%palem%", "%palem%", 20)).toEqual([]);
      expect((await s.review("H1", 1))!.reviewed).toBe(0);
      await s.importRows({ ...data, hamlets: [{ ...data.hamlets[0], name_en: "Beta Peta" }, data.hamlets[1]] }, 0);
      expect(await s.searchHamlets("%beta%", "%beta%", 20)).toMatchObject([{ id: "H1", name_en: "Beta Peta", reviewed: 1 }]);
      expect(await s.searchHamlets("%బీటా%", "%బీటా%", 20)).toHaveLength(1);
      expect(await s.countHamlets(0)).toBe(1);
      expect((await s.hamlets(0, 10, 0)).map((h) => h.id)).toEqual(["H2"]);
      expect(await s.countUnits()).toBe(4);
      expect(await s.review("nope", 1)).toBeUndefined();
      expect((await s.searchVillages("%alpha%", "%alpha%", "2026-01-01", 5)).map((v) => v.name_en)).toEqual(["Alpha Renamed"]);
      expect((await s.hamletNames("V")).length).toBe(2);
    }));

    it("the unit tree and the reach of a grant: levels, children, roots, villages of a seat, seats of a mandal, districts of a seat (S-250)", () => on(async (s) => {
      const u = (lgd_code: string, level: string, name_en: string, parent_lgd: string | null, valid_to: string | null = null) => ({ lgd_code, level, name_en, name_te: null, parent_lgd, valid_from: "2000-01-01", valid_to });
      await s.importRows({
        units: [u("S", "state", "State", null), u("D1", "district", "Dist B", "S"), u("D2", "district", "Dist A", "S"), u("M1", "mandal", "Mandal", "D1"), u("M2", "mandal", "Mandal Two", "D2"),
          u("V1", "village", "Vil One", "M1"), u("V2", "village", "Vil Two", "M2"), u("V3", "village", "Gone", "M1", "2010-01-01"), u("C1", "constituency", "Seat", "D1"), u("C2", "constituency", "Seat Two", "D1")],
        hamlets: [],
        links: [{ village_lgd: "V1", constituency_lgd: "C1", valid_from: "2000-01-01", valid_to: null }, { village_lgd: "V2", constituency_lgd: "C1", valid_from: "2000-01-01", valid_to: null },
          { village_lgd: "V1", constituency_lgd: "C2", valid_from: "2000-01-01", valid_to: "2015-01-01" }, { village_lgd: "V3", constituency_lgd: "C2", valid_from: "2000-01-01", valid_to: null }],
      }, 0);
      const day = "2026-01-01";
      expect((await s.unitsAtLevel("district", day, 10)).map((x) => x.lgd_code)).toEqual(["D2", "D1"]); // by English name
      expect((await s.unitsAtLevel("district", day, 1)).length).toBe(1);
      expect((await s.rootStates(day)).map((x) => x.lgd_code)).toEqual(["S"]);
      expect((await s.childrenOf("D1", day, 10)).map((x) => x.lgd_code)).toEqual(["M1"]); // seats are not children
      expect((await s.childrenOf("M1", day, 10)).map((x) => x.lgd_code)).toEqual(["V1"]); // V3 ended in 2010
      expect(await s.hasChildren("D1", day)).toBe(true);
      expect(await s.hasChildren("V1", day)).toBe(false);
      expect((await s.villagesOfConstituency("C1", day, 10)).map((x) => x.lgd_code).sort()).toEqual(["V1", "V2"]);
      expect(await s.villagesOfConstituency("C2", day, 10)).toEqual([]); // V1 link ended, V3 ended
      expect(await s.constituenciesOfMandal("M1", day)).toEqual(["C1"]);
      expect((await s.constituenciesOfMandal("M1", "2012-01-01")).sort()).toEqual(["C1", "C2"]);
      expect((await s.districtsOfConstituency("C1", day)).sort()).toEqual(["D1", "D2"]);
    }));

    it("simultaneous imports of the same dataset leave one copy of each row", () => on(async (s, db) => {
      const dataset = { units: [{ lgd: "S", level: "state", en: "Teststate", parent: null, from: "2000-01-01", to: null }], hamlets: [{ id: "H9", en: "Delta", village: "S" }], villageConstituency: [] };
      await Promise.all([importGeoAsync(dataset, { db }), importGeoAsync(dataset, { db }), importGeoAsync(dataset, { db })]);
      expect(await s.countUnits()).toBe(1);
      expect(await s.countHamlets(0)).toBe(1);
    }));
  });
}

const TABLES = new Set(["admin_unit", "hamlet", "village_constituency"]);
suite("sqlite", async () => {
  const db = SqliteDb.open(":memory:");
  const o = issuesSqliteObjects().filter((x) => TABLES.has(x.tbl_name));
  for (const x of [...o.filter((y) => y.type === "table"), ...o.filter((y) => y.type === "index")]) await db.exec(x.sql);
  return { db, done: () => db.close() };
});

const URL_ = process.env.MYSQL_TEST_URL;
if (URL_) {
  suite("mysql", async () => {
    const name = "pp_dev2_geo_" + crypto.randomBytes(5).toString("hex");
    const u = parseMysqlUrl(URL_);
    const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    const db = new MysqlDb({ ...parseMysqlUrl(URL_, name), poolSize: 4 });
    await migrate(db, issuesMysqlMigrations());
    return { db, done: async () => { await db.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); } };
  });
}
