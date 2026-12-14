import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { storeAccounts, storeGrants } from "../../server/data/grants";
import { mysqlConfigFromEnv, readSecret } from "../../server/data/secrets";
import { dbTlsProblems } from "../../server/data/tlsPolicy";

/** S-272 @E2E-313: database secrets from the environment or from mounted files (<NAME>_FILE). */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-secret-"));
const file = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("database secrets", () => {
  it("reads a variable, or the file named by <NAME>_FILE without its last line break", () => {
    expect(readSecret("X", { X: "direct" })).toBe("direct");
    expect(readSecret("X", { X_FILE: file("lf", "from file\n") })).toBe("from file");
    expect(readSecret("X", { X_FILE: file("crlf", "﻿ p w \r\n\r\n") })).toBe(" p w ");
    expect(readSecret("X", { X: "", X_FILE: "" })).toBeUndefined();
    expect(readSecret("X", {})).toBeUndefined();
  });

  it("refuses both forms at once, an unreadable file and an empty one, naming the variable and no value", () => {
    const f = file("value", "s3cret-value");
    for (const [env, message] of [
      [{ X: "s3cret-other", X_FILE: f }, /X and X_FILE are both set/],
      [{ X_FILE: path.join(dir, "missing") }, /X_FILE names a file that cannot be read/],
      [{ X_FILE: file("empty", "\n") }, /X_FILE names an empty file/],
    ] as const) {
      expect(() => readSecret("X", env)).toThrow(message);
      expect(() => readSecret("X", env)).not.toThrow(/s3cret/);
    }
  });

  it("gives the store connection the password of a mounted file", () => {
    const cfg = mysqlConfigFromEnv("identity", { PP_DB_IDENTITY_URL: "mysql://u@localhost:3306/pp_identity", PP_DB_IDENTITY_PASSWORD_FILE: file("pw", "mounted-password\n") });
    expect(cfg).toMatchObject({ user: "u", password: "mounted-password" });
  });

  it("checks the TLS rules of a URL that comes from a file as well", () => {
    expect(dbTlsProblems({ PP_MIGRATE_AUDIT_URL_FILE: file("url", "mysql://u@10.1.2.3/x\n") })[0]).toMatch(/PP_MIGRATE_AUDIT_URL names its host by an IP/);
    expect(dbTlsProblems({ PP_DB_AUDIT_URL_FILE: path.join(dir, "none") })).toEqual(["PP_DB_AUDIT_URL_FILE names a file that cannot be read"]);
  });
});

describe("grants of one instance @E2E-312", () => {
  it("can be limited to the stores that server holds", () => {
    const a = storeAccounts("pp_");
    const audit = storeGrants(a, "%", ["audit"]), rest = storeGrants(a, "%", ["identity", "issues", "survey"]);
    expect(audit.every((s) => s.includes("pp_audit"))).toBe(true);
    expect(rest.some((s) => s.includes("audit"))).toBe(false);
    expect([...rest, ...audit]).toEqual(storeGrants(a, "%"));
  });
});
