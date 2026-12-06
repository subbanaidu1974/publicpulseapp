/**
 * Prints the SQL that creates one least-privilege database user per store and grants it (S-272). Nothing is executed.
 *   npx tsx scripts/db-grants.ts [host-pattern] [schema-prefix]      e.g. 10.0.% pp_
 * Run the output as a database administrator. Every user must connect over TLS (REQUIRE SSL). RANDOM PASSWORD makes MySQL print each
 * password once; put it straight into the secret store. Schema changes are not run by these users (docs/backend/DB_SECURITY.md).
 */
import { mysqlAccount, storeAccounts, storeGrants } from "../server/data";

export function dbSql(prefix = "pp_", host = "%"): string[] {
  const a = storeAccounts(prefix);
  const users = [a.identity.user, a.issues.user, a.survey.user, a.audit.app, a.audit.verifier, a.audit.redactor];
  return [...users.map((u) => `CREATE USER ${mysqlAccount(u, host)} IDENTIFIED BY RANDOM PASSWORD REQUIRE SSL`), ...storeGrants(a, host)];
}

if (/db-grants\.ts$/.test(process.argv[1] ?? "")) {
  const [host, prefix] = process.argv.slice(2);
  console.log(dbSql(prefix, host).map((s) => s + ";").join("\n"));
}
