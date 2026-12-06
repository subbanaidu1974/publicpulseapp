import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { surveyMysqlDdl } from "../../scripts/survey-schema-lib";
import { HISTORY_TABLES, historyMigrations } from "../../server/data/repos/history";

/**
 * S-254 checklist: every content and operations area named in the story is either on a data-layer repository with a MySQL schema, or has no
 * tables at all. An area that grows a table, or reaches the database through the synchronous handle again, fails here.
 */
const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const files = (rel: string): string[] => fs.statSync(path.join(ROOT, rel)).isFile() ? [rel]
  : fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((e) => files(`${rel}/${e.name}`)).filter((f) => f.endsWith(".ts"));
const SYNC = /node:sqlite|\.prepare\(|\bgetDb\(|\bgetStore\(/;
const identity = () => read("server/data/schema/identity.mysql.sql");
const history = () => String((historyMigrations()[0].sql as { mysql: string }).mysql).replace(/`/g, "");

interface Area { area: string; code: string; repo: string | null; schema?: () => string; prefix?: string; syncLeft?: string[] }
const AREAS: Area[] = [
  { area: "broadcast polls", code: "server/civic/broadcast", repo: "server/data/repos/broadcast.ts", schema: () => surveyMysqlDdl().replace(/`/g, ""), prefix: "bpoll_" },
  { area: "videocast", code: "server/civic/videocast", repo: "server/data/repos/videocast.ts", schema: () => identity().replace(/`/g, ""), prefix: "vcast_" },
  { area: "media hub", code: "server/civic/mediahub", repo: "server/data/repos/mediahub.ts", schema: () => identity().replace(/`/g, ""), prefix: "mhub_" },
  // the erasure hook in notify/schema.ts stays synchronous until the async erasure framework is adopted (second wave)
  { area: "notifications", code: "server/civic/notify", repo: "server/data/repos/notify.ts", schema: () => identity().replace(/`/g, ""), prefix: "notify_", syncLeft: ["server/civic/notify/schema.ts"] },
  { area: "history", code: "server/history", repo: "server/data/repos/history.ts", schema: history },
  { area: "count day", code: "server/countday", repo: null },
  { area: "jobs", code: "server/civic/jobs.ts", repo: null },
];

describe("content and operations tables are on repositories, or there are none @E2E-345", () => {
  for (const a of AREAS) {
    it(a.area, () => {
      const code = files(a.code);
      expect(code.length).toBeGreaterThan(0);
      expect(code.filter((f) => SYNC.test(read(f)))).toEqual(a.syncLeft ?? []);
      if (!a.repo) { expect(code.filter((f) => /CREATE TABLE/i.test(read(f)))).toEqual([]); return; }
      expect(fs.existsSync(path.join(ROOT, a.repo))).toBe(true);
      const ddl = a.schema!();
      const created = a.prefix
        ? code.flatMap((f) => [...read(f).matchAll(new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?(${a.prefix}\\w+)`, "g"))].map((m) => m[1]))
        : HISTORY_TABLES.slice();
      expect(created.length).toBeGreaterThan(0);
      expect(created.filter((t) => !ddl.includes(`CREATE TABLE IF NOT EXISTS ${t} `))).toEqual([]);
    });
  }
});
