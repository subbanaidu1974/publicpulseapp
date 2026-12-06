import { describe, expect, it } from "vitest";
import { classify, policyViolations, type Migration } from "../../server/data";
import { retryConnect } from "../../server/data/mysqlAdapter";
import { auditMigrations } from "../../server/data/schema/audit";
import { identityMysqlMigrations } from "../../server/data/schema/identity";
import { issuesMysqlMigrations } from "../../server/data/schema/issues";

/** S-249 expand-then-contract: no data-layer migration both creates or adds and drops or renames. */
describe("expand-then-contract policy (S-249) @E2E-302", () => {
  it("accepts migrations that only expand or only contract", () => {
    const good: Migration[] = [
      { id: "g1", sql: "CREATE TABLE IF NOT EXISTS a (id INT PRIMARY KEY); CREATE UNIQUE INDEX i ON a (id); ALTER TABLE a ADD COLUMN b INT;" },
      { id: "g2", sql: "-- once nothing reads the old table: DROP it. CREATE TABLE in a comment does not count\nDROP TABLE old_a; ALTER TABLE a DROP COLUMN b;" },
      { id: "g3", sql: "INSERT INTO a (id) VALUES (1); UPDATE a SET id = 2 WHERE id = 1; INSERT INTO t (s) VALUES ('DROP TABLE a; CREATE TABLE b');" },
      { id: "g4", sql: "ALTER TABLE a ALTER COLUMN b DROP DEFAULT; CREATE TABLE c (id INT);" },
      { id: "g5", sql: { sqlite: "CREATE TABLE d (id INT)", mysql: "CREATE TABLE d (id INT)" } },
    ];
    expect(policyViolations(good)).toEqual([]);
  });
  it("rejects each mixed form and names the migration and engine", () => {
    const bad: Migration[] = [
      { id: "b1", sql: "ALTER TABLE a ADD COLUMN new_name TEXT; ALTER TABLE a DROP COLUMN old_name;" },
      { id: "b2", sql: "CREATE TABLE a2 (id INT); DROP TABLE a;" },
      { id: "b3", sql: "ALTER TABLE a ADD COLUMN x INT; ALTER TABLE a RENAME COLUMN y TO z;" },
      { id: "b4", sql: "CREATE INDEX i2 ON a (x); RENAME TABLE a TO b;" },
      { id: "b5", sql: "ALTER TABLE `a` ADD `x` INT, DROP `y`;" },
      { id: "b6", sql: "ALTER TABLE a CHANGE y z INT; CREATE TABLE q (id INT);" },
      { id: "b7", sql: { sqlite: "CREATE TABLE ok (id INT)", mysql: "CREATE TABLE ok (id INT); DROP INDEX i ON a;" } },
    ];
    const v = policyViolations(bad);
    expect(v).toHaveLength(bad.length);
    bad.forEach((m, i) => expect(v[i]).toContain(m.id));
    expect(v[6]).toContain("(mysql)");
    expect(classify("DROP TABLE a")).toEqual({ expands: [], contracts: ["DROP"] });
  });
  it("every data-layer migration list in the repository follows the policy", () => {
    expect(policyViolations([...identityMysqlMigrations(), ...issuesMysqlMigrations(), ...auditMigrations()])).toEqual([]);
  });
});

describe("connect retry on MySQL (S-249) @E2E-302", () => {
  it("repeats only a connection that never opened, and gives up after the attempts", async () => {
    let n = 0;
    expect(await retryConnect(async () => { if (++n < 3) throw new Error("connect ETIMEDOUT"); return "ok"; })).toBe("ok");
    expect(n).toBe(3);
    n = 0;
    await expect(retryConnect(async () => { n++; throw new Error("connect ETIMEDOUT"); })).rejects.toThrow("ETIMEDOUT");
    expect(n).toBe(3);
    for (const message of ["read ETIMEDOUT", "Lock wait timeout exceeded", "connect ECONNREFUSED 127.0.0.1:1"]) {
      n = 0;
      await expect(retryConnect(async () => { n++; throw new Error(message); })).rejects.toThrow(message);
      expect(n, message).toBe(1);
    }
  });
});
