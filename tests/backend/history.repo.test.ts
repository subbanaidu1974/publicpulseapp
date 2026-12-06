import { afterAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import mysql from "mysql2/promise";
import { buildHistory, migrateHistory, openHistoryDb, recordCorrection } from "../../server/history/store";
import { createHistoryRouter } from "../../server/history/api";
import { MysqlDb, parseMysqlUrl, SqliteDb, verifyTables, type Db } from "../../server/data";
import { HISTORY_TABLES } from "../../server/data/repos/history";

/** The history store on the data layer (S-254): the same data, the same answers and the same append-only rules on SQLite and MySQL 8.4. */
const MYSQL_URL = process.env.MYSQL_TEST_URL;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "history-db-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const NOW = new Date("2026-12-01T10:00:00.000Z");

describe("history store taken over from before the port @E2E-344", () => {
  it("keeps the revisions of a history.db that has the tables but no migrations table", { timeout: 60_000 }, async () => {
    const file = path.join(tmp, "old.db");
    const first = await buildHistory({ dbPath: file, now: NOW });
    const raw = SqliteDb.open(file);
    await raw.exec("DROP TABLE migrations;");
    await raw.close();
    const again = await buildHistory({ dbPath: file, now: NOW });
    expect(again.revisions).toEqual([]);
    expect(again.counts).toEqual(first.counts);
  });
});

if (MYSQL_URL) {
  describe("history store on MySQL 8.4 @E2E-344", { timeout: 240_000 }, () => {
    it("builds the repository data with the same row counts and checksums as SQLite, answers the API the same and refuses to change revisions", async () => {
      const name = "pp_dev3_hi_" + crypto.randomBytes(5).toString("hex");
      const u = parseMysqlUrl(MYSQL_URL);
      const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
      await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      const my = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL, name), poolSize: 4 });
      const file = path.join(tmp, "real.db");
      let lite: Db | null = null;
      const servers: { close: () => void }[] = [];
      try {
        const a = await buildHistory({ dbPath: file, now: NOW });
        const b = await buildHistory({ db: my, now: NOW });
        expect(b.counts).toEqual(a.counts);
        expect(b.counts.results).toBeGreaterThan(10_000);
        lite = await openHistoryDb(file);
        const same = await verifyTables(lite, my, [...HISTORY_TABLES]);
        expect(same.tables.filter((t) => !t.same)).toEqual([]);

        const serve = async (opts: Parameters<typeof createHistoryRouter>[0]) => {
          const app = express(); app.use(createHistoryRouter(opts));
          const s = app.listen(0, "127.0.0.1"); servers.push(s);
          await new Promise((r) => s.once("listening", r));
          return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
        };
        const [one, two] = [await serve({ dbPath: file }), await serve({ db: my })];
        const seat = (await lite.get<{ state: string; type: string; ac_no: number }>("SELECT state, type, ac_no FROM constituencies WHERE state = 'AP' AND type = 'assembly' ORDER BY ac_no LIMIT 1"))!;
        const party = (await lite.get<{ party_code: string }>("SELECT party_code FROM results WHERE position = 1 AND party_code <> 'IND' ORDER BY party_code LIMIT 1"))!.party_code;
        for (const p of ["/history/datasets", "/history/revisions?limit=200", "/history/revisions?dataset=people-office-holders", "/history/elections", "/history/elections?state=AP&type=assembly",
          `/history/constituency/${seat.state}/${seat.ac_no}`, "/history/office-holders?asOf=2026-06-01", `/history/party/${encodeURIComponent(party)}/seats-over-time`]) {
          const [x, y] = [await fetch(one + p), await fetch(two + p)];
          expect([p, y.status]).toEqual([p, 200]);
          const norm = (j: any) => { for (const pt of j.points ?? []) pt.alliance = pt.alliance?.split(",").sort().join(",") ?? null; return j; }; // GROUP_CONCAT order is not defined
          expect(norm(await y.json()), p).toEqual(norm(await x.json()));
        }

        const again = await buildHistory({ db: my, now: NOW });
        expect(again.revisions).toEqual([]);
        expect(again.counts).toEqual(b.counts);
        for (const sql of ["UPDATE dataset_revisions SET dataset = 'x'", "DELETE FROM dataset_revisions"]) await expect(my.run(sql)).rejects.toThrow(/dataset_revisions is append-only/);
        expect(await recordCorrection(my, { actor: "editor", table: "results", key: "k", field: "votes", reason: "typo 🙂" })).toBeGreaterThan(0);
        for (const sql of ["UPDATE manual_corrections SET reason = 'x'", "DELETE FROM manual_corrections"]) await expect(my.run(sql)).rejects.toThrow(/manual_corrections is append-only/);
        await expect(buildHistory({ db: my, reset: true })).rejects.toThrow(/never dropped/);
        // two builds at the same moment do not record a change twice
        await my.exec("DELETE FROM office_holders;");
        await migrateHistory(my);
        const both = await Promise.all([buildHistory({ db: my, now: NOW }), buildHistory({ db: my, now: NOW })]);
        expect(both.map((r) => r.counts.office_holders)).toEqual([b.counts.office_holders, b.counts.office_holders]);
      } finally {
        for (const s of servers) s.close();
        await lite?.close(); await my.close(); await root.query(`DROP DATABASE ${name}`); await root.end();
      }
    });
    it("is not available until it has been built", async () => {
      const name = "pp_dev3_hi_" + crypto.randomBytes(5).toString("hex");
      const u = parseMysqlUrl(MYSQL_URL);
      const root = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
      await root.query(`CREATE DATABASE ${name}`);
      const my = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL, name), poolSize: 2 });
      const app = express(); app.use(createHistoryRouter({ db: my }));
      const s = app.listen(0, "127.0.0.1");
      try {
        await new Promise((r) => s.once("listening", r));
        const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/history/datasets`);
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: "history_unavailable" });
      } finally { s.close(); await my.close(); await root.query(`DROP DATABASE ${name}`); await root.end(); }
    });
  });
}
