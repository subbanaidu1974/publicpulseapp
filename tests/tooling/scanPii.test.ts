/** S-181 pre-review evidence: what the internal PII scan counts. Every value below is made up and assembled at run time. */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localUrlsOnly, scanTracked } from "../../scripts/scan-pii";

const url = (password: string, host: string) => ["mysql:/", `/app:${password}@${host}/db`].join(""); // secret-scan-allow

describe("internal PII scan", () => {
  it("treats development database addresses as information and keeps a real-looking server high", () => {
    for (const l of [url("devpass", "127.0.0.1:3307"), url("devpass", "mysql:3306"), url("secret", "host:port"), url("${PW}", "db.internal.example:3306")]) expect(localUrlsOnly(l), l).toBe(true);
    expect(localUrlsOnly(url("Zk3Qp9xLm2", "db.peoplepulse.in:3306"))).toBe(false);
    expect(localUrlsOnly(`${url("devpass", "127.0.0.1")} ${url("Zk3Qp9xLm2", "203.0.113.9")}`)).toBe(false);
  });

  it("does not read a map node id as a mobile number", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-scan-"));
    try {
      const mobile = "9" + "876501234";
      fs.writeFileSync(path.join(dir, "a.ts"), `const n = "node/${mobile}";\nconst p = "${mobile}";\n`);
      const found = scanTracked(dir, ["a.ts"]).filter((f) => f.rule === "indian-mobile");
      expect(found.map((f) => f.line)).toEqual([2]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
