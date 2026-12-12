import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tlsOptions } from "../../server/data/mysqlAdapter";
import { mysqlConfigFromEnv } from "../../server/data/secrets";
import { assertDbTls, dbTlsProblems } from "../../server/data/tlsPolicy";

/** S-272 @E2E-313: startup validation of the database TLS settings. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-tls-"));
const goodCa = path.join(dir, "ca.pem"); fs.writeFileSync(goodCa, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
const badCa = path.join(dir, "bad.pem"); fs.writeFileSync(badCa, "not a certificate");
afterEach(() => { delete process.env.NODE_ENV; process.env.NODE_ENV = "test"; });

describe("database TLS startup validation", () => {
  it("accepts a named remote host with a CA in production", () => {
    expect(dbTlsProblems({ NODE_ENV: "production", PP_DB_IDENTITY_URL: "mysql://u@db.internal.example:3306/pp_identity", PP_DB_TLS_CA: goodCa })).toEqual([]);
  });
  it("refuses a database on this machine without TLS in production, accepts it with a CA", () => {
    const env = { NODE_ENV: "production", PP_DB_ISSUES_URL: "mysql://u@127.0.0.1/pp_issues" };
    expect(dbTlsProblems(env)[0]).toMatch(/PP_DB_ISSUES_URL: in production a database on this machine also needs TLS/);
    expect(dbTlsProblems({ ...env, PP_DB_TLS_CA: goodCa })).toEqual([]);
    expect(dbTlsProblems({ ...env, NODE_ENV: "test" })).toEqual([]); // development and tests may stay unencrypted on this machine
  });
  it("refuses switches that turn TLS off, an IP address, an unreadable or non-PEM CA, and a non-mysql URL", () => {
    expect(dbTlsProblems({ PP_DB_SURVEY_URL: "mysql://u@db.example/x?ssl=false" })).toEqual(["PP_DB_SURVEY_URL switches TLS off"]);
    expect(dbTlsProblems({ PP_MIGRATE_AUDIT_URL: "mysql://u@10.1.2.3/x" })[0]).toMatch(/IP address/);
    expect(dbTlsProblems({ NODE_ENV: "production", PP_DB_TLS_CA: badCa })[0]).toMatch(/does not contain a PEM/);
    expect(dbTlsProblems({ PP_DB_TLS_CA: path.join(dir, "missing.pem") })[0]).toMatch(/cannot be read/);
    expect(dbTlsProblems({ PP_DB_IDENTITY_URL: "not a url" })[0]).toMatch(/not a mysql:\/\/ URL/);
  });
  it("assertDbTls lists every problem and never repeats a password", () => {
    const env = { NODE_ENV: "production", PP_DB_IDENTITY_URL: "mysql://u:hunter2@localhost/x", PP_DB_ISSUES_URL: "mysql://u:hunter2@10.0.0.5/y" };
    let msg = "";
    try { assertDbTls(env); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/PP_DB_IDENTITY_URL/);
    expect(msg).toMatch(/PP_DB_ISSUES_URL/);
    expect(msg).not.toContain("hunter2");
  });
  it("mysqlConfigFromEnv refuses before reading anything else", () => {
    expect(() => mysqlConfigFromEnv("identity", { NODE_ENV: "production", PP_DB_IDENTITY_URL: "mysql://u@localhost/x" })).toThrow(/TLS settings refused/);
    expect(mysqlConfigFromEnv("identity", { NODE_ENV: "production", PP_DB_IDENTITY_URL: "mysql://u@db.example/x", PP_DB_TLS_CA: goodCa })?.host).toBe("db.example");
  });
  it("tlsOptions: production forces TLS on this machine too and refuses ssl:false", () => {
    process.env.NODE_ENV = "production";
    expect(tlsOptions({ host: "localhost" })).toMatchObject({ rejectUnauthorized: true });
    expect(() => tlsOptions({ host: "localhost", ssl: false })).toThrow(/production/);
    process.env.NODE_ENV = "test";
    expect(tlsOptions({ host: "localhost" })).toBeUndefined();
    expect(() => tlsOptions({ host: "db.example", ssl: false })).toThrow();
  });
});
