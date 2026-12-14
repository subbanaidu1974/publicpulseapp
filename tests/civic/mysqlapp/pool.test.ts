import { describe, expect, it } from "vitest";
import { MysqlDb, parseMysqlUrl } from "../../../server/data";

/** A burst larger than the pool waits its turn (S-271: 300 requests at once). Needs MYSQL_TEST_URL. */
const URL_ = process.env.MYSQL_TEST_URL;

describe.skipIf(!URL_)("MySQL pool under a burst", () => {
  it("serves 600 calls at once on a pool of 2", async () => {
    const db = new MysqlDb({ ...parseMysqlUrl(URL_!, "mysql"), poolSize: 2 });
    try {
      const rows = await Promise.all(Array.from({ length: 600 }, (_, i) => db.get<{ n: number }>("SELECT ? AS n", [i])));
      expect(rows.map((r) => Number(r!.n))).toEqual(Array.from({ length: 600 }, (_, i) => i));
    } finally { await db.close(); }
  });

  it("still refuses past its queue limit, so a stuck database cannot fill the memory", async () => {
    const db = new MysqlDb({ ...parseMysqlUrl(URL_!, "mysql"), poolSize: 1, queueLimit: 1 });
    try {
      const all = await Promise.allSettled(Array.from({ length: 5 }, () => db.get("SELECT SLEEP(0.05)")));
      expect(all.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toContainEqual(expect.stringContaining("Queue limit reached"));
      expect(all.some((r) => r.status === "fulfilled")).toBe(true);
    } finally { await db.close(); }
  });
});
