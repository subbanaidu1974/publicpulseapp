import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbSql } from "../../scripts/db-grants";
import { MysqlDb, SqliteDb, ident, migrate, parseMysqlUrl, type MysqlConfig } from "../../server/data";
import { appGrants, storeAccounts, storeGrants } from "../../server/data/grants";
import { tlsOptions } from "../../server/data/mysqlAdapter";
import { auditMigrations } from "../../server/data/schema/audit";
import { mysqlConfigFromEnv, readSecret } from "../../server/data/secrets";

/**
 * S-272: database security. The generated grants give each store's user its own schema and nothing else; TLS cannot be switched off for a
 * database on another machine; database secrets are read in one place.
 */
const URL_ = process.env.MYSQL_TEST_URL;

describe("generated least-privilege grants (S-272) @E2E-312", () => {
  const accounts = storeAccounts("pp_");

  it("every user is granted something in exactly one schema, and nothing server-wide", () => {
    const sql = storeGrants(accounts, "10.0.%");
    const seen = new Map<string, Set<string>>();
    for (const s of sql) {
      expect(s).not.toMatch(/\*\.\*|WITH GRANT OPTION|ALL PRIVILEGES|\b(CREATE|DROP|ALTER|TRIGGER|FILE|SUPER|REFERENCES|INDEX)\b/);
      const m = /^GRANT .+ ON `?([A-Za-z0-9_\\]+)`?\.(?:\*|[a-z_]+) TO '([^']+)'@'10\.0\.%'$/.exec(s);
      expect(m, s).toBeTruthy();
      const schema = m![1].replace(/\\/g, "");
      seen.set(m![2], (seen.get(m![2]) ?? new Set()).add(schema));
    }
    expect(Object.fromEntries([...seen].map(([u, s]) => [u, [...s]]))).toEqual({
      pp_identity_app: ["pp_identity"], pp_issues_app: ["pp_issues"], pp_survey_app: ["pp_survey"],
      pp_audit_app: ["pp_audit"], pp_audit_verify: ["pp_audit"], pp_audit_redact: ["pp_audit"],
    });
  });

  it("escapes the underscore, which MySQL reads as a wildcard in a database-level grant", () => {
    expect(appGrants("pp_identity", "u1", "%")).toEqual(["GRANT SELECT, INSERT, UPDATE, DELETE ON `pp\\_identity`.* TO 'u1'@'%'"]);
  });

  it("refuses two stores on one schema or one user, and unsafe names", () => {
    expect(() => storeGrants({ ...accounts, issues: { ...accounts.issues, schema: "pp_identity" } })).toThrow(/different schema/);
    expect(() => storeGrants({ ...accounts, issues: { ...accounts.issues, user: "pp_identity_app" } })).toThrow(/different user/);
    expect(() => storeGrants({ ...accounts, survey: { schema: "pp_survey; DROP", user: "x" } })).toThrow();
    expect(() => appGrants("pp_identity", "a'b", "%")).toThrow(/unsafe/);
    expect(() => appGrants("pp_identity", "u1", "x'--")).toThrow(/unsafe/);
  });

  it("the script prints users that require TLS, with passwords the server makes up", () => {
    const sql = dbSql("pp_", "10.0.%");
    const users = sql.filter((s) => s.startsWith("CREATE USER"));
    expect(users).toHaveLength(6);
    for (const u of users) expect(u).toMatch(/^CREATE USER '[a-z_]+'@'10\.0\.%' IDENTIFIED BY RANDOM PASSWORD REQUIRE SSL$/);
    expect(sql.filter((s) => s.startsWith("GRANT"))).toEqual(storeGrants(accounts, "10.0.%"));
  });

  describe.skipIf(!URL_)("on MySQL 8.4: a store's user cannot reach another store", () => {
    const run = crypto.randomBytes(3).toString("hex");
    const prefix = `pp_dev1_g${run}_`;
    const real = storeAccounts(prefix);
    // The user names of storeAccounts would pass MySQL's 32 characters only with a short prefix; these stay inside it.
    const sibling = `pp_dev1_g${run}Xidentity`; // matches the schema name if "_" were left as a wildcard
    const password = crypto.randomBytes(18).toString("base64url");
    const users = [real.identity.user, real.issues.user, real.survey.user, real.audit.app];
    let admin: MysqlDb;
    let server: Omit<MysqlConfig, "database">;
    const schemas = [real.identity.schema, real.issues.schema, real.survey.schema, real.audit.schema];
    const created: string[] = [];
    const all = [real.identity.user, real.issues.user, real.survey.user, real.audit.app, real.audit.verifier, real.audit.redactor];
    const connect = (user: string, database: string) => new MysqlDb({ ...server, user, password, database, poolSize: 1 });

    beforeAll(async () => {
      const c = parseMysqlUrl(URL_!);
      server = { host: c.host, port: c.port, user: c.user, password: c.password };
      admin = new MysqlDb({ ...server, database: "information_schema", poolSize: 2 });
      for (const s of [...schemas, sibling]) { await admin.run(`CREATE DATABASE ${ident(s)} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); created.push(s); }
      for (const s of [schemas[0], schemas[1], schemas[2], sibling]) await admin.run(`CREATE TABLE ${ident(s)}.thing (id INT PRIMARY KEY, v VARCHAR(20))`);
      const audit = new MysqlDb({ ...server, database: real.audit.schema, poolSize: 2 });
      try { await migrate(audit, auditMigrations(), { lockName: real.audit.schema }); } finally { await audit.close(); }
      for (const u of all) await admin.run(`CREATE USER '${u}'@'%' IDENTIFIED BY '${password}'`);
      for (const g of storeGrants(real, "%")) await admin.run(g);
    }, 120_000);

    afterAll(async () => {
      if (!admin) return;
      for (const u of all) await admin.run(`DROP USER IF EXISTS '${u}'@'%'`);
      for (const s of created) await admin.run(`DROP DATABASE ${ident(s)}`);
      await admin.close();
    }, 120_000);

    it("server settings under which the escaped grants mean what they say", async () => {
      expect(Number((await admin.get<{ p: number }>("SELECT @@partial_revokes AS p"))!.p)).toBe(0);
    });

    it("each application user works in its own schema only", { timeout: 120_000 }, async () => {
      for (let i = 0; i < users.length; i++) {
        const own = schemas[i], table = own === real.audit.schema ? "audit_log" : "thing";
        const db = connect(users[i], own);
        try {
          if (own !== real.audit.schema) {
            await db.run("INSERT INTO thing (id, v) VALUES (1, 'a')");
            await db.run("UPDATE thing SET v = 'b' WHERE id = 1");
            await db.run("DELETE FROM thing WHERE id = 1");
          }
          await db.all(`SELECT * FROM ${table}`);
          for (const other of [...schemas, sibling].filter((s) => s !== own)) {
            const t = other === real.audit.schema ? "audit_log" : "thing";
            await expect(db.all(`SELECT * FROM ${ident(other)}.${t}`), `${users[i]} read ${other}`).rejects.toThrow(/denied/i);
            await expect(db.all(`SELECT 1 FROM ${table} a, ${ident(other)}.${t} b`), `${users[i]} joined ${other}`).rejects.toThrow(/denied/i);
            await expect(db.run(`DELETE FROM ${ident(other)}.${t}`), `${users[i]} deleted in ${other}`).rejects.toThrow(/denied/i);
          }
          for (const ddl of ["CREATE TABLE more (id INT)", `DROP TABLE ${table}`, `ALTER TABLE ${table} ADD COLUMN extra INT`]) await expect(db.run(ddl), `${users[i]}: ${ddl}`).rejects.toThrow(/denied/i);
          const seen = (await db.all<{ s: string }>("SELECT SCHEMA_NAME AS s FROM information_schema.SCHEMATA")).map((r) => r.s).filter((s) => s.startsWith("pp_"));
          expect(seen).toEqual([own]);
        } finally { await db.close(); }
        const elsewhere = connect(users[i], schemas[(i + 1) % schemas.length]);
        try { await expect(elsewhere.all("SELECT 1")).rejects.toThrow(/denied/i); } finally { await elsewhere.close(); }
      }
    });

    it("a password is rotated without a gap: old and new both work until the old one is discarded", { timeout: 60_000 }, async () => {
      const user = real.identity.user, next = crypto.randomBytes(18).toString("base64url");
      const signIn = async (pw: string) => { const db = new MysqlDb({ ...server, user, password: pw, database: real.identity.schema, poolSize: 1 }); try { await db.all("SELECT 1"); } finally { await db.close(); } };
      await admin.run(`ALTER USER '${user}'@'%' IDENTIFIED BY '${next}' RETAIN CURRENT PASSWORD`);
      try {
        await signIn(password);
        await signIn(next);
        await admin.run(`ALTER USER '${user}'@'%' DISCARD OLD PASSWORD`);
        await expect(signIn(password)).rejects.toThrow(/denied/i);
        await signIn(next);
      } finally { await admin.run(`ALTER USER '${user}'@'%' IDENTIFIED BY '${password}'`); }
    });

    it("the audit users keep their own limits", async () => {
      const verifier = connect(real.audit.verifier, real.audit.schema);
      try {
        await verifier.all("SELECT * FROM audit_log");
        await expect(verifier.run("DELETE FROM audit_log")).rejects.toThrow(/denied/i);
        await expect(verifier.all(`SELECT * FROM ${ident(real.identity.schema)}.thing`)).rejects.toThrow(/denied/i);
      } finally { await verifier.close(); }
    });
  });
});

describe("TLS to the database (S-272) @E2E-313", () => {
  const base = { user: "u", password: "p", database: "d" };

  it("is on by default for another machine, with the certificate chain and the host name checked", () => {
    expect(tlsOptions({ ...base, host: "db.internal.example" })).toEqual({ rejectUnauthorized: true, verifyIdentity: true });
    expect(tlsOptions({ ...base, host: "db.internal.example", ca: "PEM" })).toEqual({ rejectUnauthorized: true, verifyIdentity: true, ca: "PEM" });
  });
  it("cannot be switched off for another machine, and refuses an address whose name cannot be checked", () => {
    expect(() => tlsOptions({ ...base, host: "db.internal.example", ssl: false })).toThrow(/cannot be switched off/);
    expect(() => new MysqlDb({ ...base, host: "10.1.2.3", ssl: false })).toThrow(/cannot be switched off/);
    expect(() => tlsOptions({ ...base, host: "10.1.2.3" })).toThrow(/host name/);
    expect(() => tlsOptions({ ...base, host: "2001:db8::5" })).toThrow(/host name/);
  });
  it("is optional on this machine only", () => {
    for (const host of ["localhost", "127.0.0.1", "::1"]) {
      expect(tlsOptions({ ...base, host })).toBeUndefined();
      expect(tlsOptions({ ...base, host, ssl: true })).toEqual({ rejectUnauthorized: true });
    }
    expect(parseMysqlUrl("mysql://u:p@[::1]:3307/d").host).toBe("::1");
  });

  /**
   * A real TLS connection to the local container. Its certificate authority is self-made by MySQL and its server certificate names no host,
   * so only the chain can be checked here; the host name check was NOT exercised against a real server.
   */
  describe.skipIf(!URL_)("on the local MySQL 8.4 container", () => {
    const c = () => parseMysqlUrl(URL_!);
    let ca = "";
    beforeAll(async () => {
      // Read the authority the server presents (its certificate is public). Trusting it on first sight is acceptable in this test only.
      const probe = await mysql.createConnection({ host: c().host, port: c().port, user: c().user, password: c().password, ssl: { rejectUnauthorized: false } });
      try {
        const stream = (probe as unknown as { connection: { stream: import("node:tls").TLSSocket } }).connection.stream;
        let cert = stream.getPeerCertificate(true);
        while (cert.issuerCertificate && cert.issuerCertificate.fingerprint256 !== cert.fingerprint256) cert = cert.issuerCertificate;
        ca = new crypto.X509Certificate(cert.raw).toString();
      } finally { await probe.end(); }
    }, 60_000);
    const cipher = async (db: MysqlDb) => (await db.get<{ Value: string }>("SHOW SESSION STATUS LIKE 'Ssl_cipher'"))!.Value;

    it("connects encrypted when the authority is configured, and refuses the server without it", { timeout: 60_000 }, async () => {
      const good = new MysqlDb({ ...c(), ssl: true, ca, poolSize: 1 });
      try { expect(await cipher(good)).not.toBe(""); } finally { await good.close(); }
      const unknown = new MysqlDb({ ...c(), ssl: true, poolSize: 1 });
      try { await expect(unknown.all("SELECT 1")).rejects.toThrow(/certificate/i); } finally { await unknown.close(); }
    });

    it("a user created with REQUIRE SSL is refused without TLS", { timeout: 60_000 }, async () => {
      const user = "pp_dev1_tls_" + crypto.randomBytes(4).toString("hex"), password = crypto.randomBytes(18).toString("base64url");
      const admin = new MysqlDb({ ...c(), database: "information_schema", poolSize: 1 });
      await admin.run(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}' REQUIRE SSL`);
      const at = { ...c(), user, password, database: "information_schema", poolSize: 1 };
      const plain = new MysqlDb(at), secure = new MysqlDb({ ...at, ssl: true, ca });
      try {
        await expect(plain.all("SELECT 1")).rejects.toThrow(/denied/i);
        expect(await cipher(secure)).not.toBe("");
      } finally { await plain.close(); await secure.close(); await admin.run(`DROP USER '${user}'@'%'`); await admin.close(); }
    });
  });
});

describe("database secrets are read in one place (S-272) @E2E-313", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dbsec-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("each store has its own settings; the password can be kept out of the URL", () => {
    const ca = path.join(dir, "ca.pem");
    fs.writeFileSync(ca, "PEM TEXT");
    const apart = ["s:e@c", crypto.randomBytes(6).toString("hex")].join("/"); // characters that would need escaping inside a URL
    const env = { PP_DB_IDENTITY_URL: "mysql://pp_identity_app@db.example:3306/pp_identity", PP_DB_IDENTITY_PASSWORD: apart, PP_DB_TLS_CA: ca };
    expect(mysqlConfigFromEnv("identity", env)).toEqual({ host: "db.example", port: 3306, user: "pp_identity_app", password: apart, database: "pp_identity", ca: "PEM TEXT" });
    expect(mysqlConfigFromEnv("issues", env)).toBeNull();
    expect(readSecret("X", { X: "" })).toBeUndefined();
  });
  it("the pool size of a store is its own setting, and a value that is not a whole number from 1 to 100 leaves the default", () => {
    const base = { PP_DB_IDENTITY_URL: "mysql://pp_identity_app@db.example:3306/pp_identity", PP_DB_IDENTITY_PASSWORD: "x" };
    expect(mysqlConfigFromEnv("identity", { ...base, PP_DB_IDENTITY_POOL: "24" })!.poolSize).toBe(24);
    for (const bad of ["", "0", "-3", "101", "2.5", "many"]) expect(mysqlConfigFromEnv("identity", { ...base, PP_DB_IDENTITY_POOL: bad })!.poolSize, bad).toBeUndefined();
    expect(mysqlConfigFromEnv("identity", base)!.poolSize).toBeUndefined();
  });
  it("a bad setting is reported without its value", () => {
    let said = "";
    try { mysqlConfigFromEnv("audit", { PP_DB_AUDIT_URL: "hunter2 not a url" }); } catch (e) { said = (e as Error).message; }
    expect(said).toBe("PP_DB_AUDIT_URL is not a mysql:// URL");
  });
  it("SQLite stays the application's engine: nothing here changes a SQLite handle", async () => {
    const db = SqliteDb.open(":memory:");
    expect(db.engine).toBe("sqlite");
    await db.close();
  });
});
