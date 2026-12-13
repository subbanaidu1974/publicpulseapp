process.env.CIVIC_DB = ":memory:";
const { issuesMysqlDdl } = await import("./issues-schema-lib");

// Prints the MySQL translation of the issues store as the code creates it today, to help write an entry in server/data/schema/upgrades.ts
// (S-256). It writes nothing: issues.mysql.sql is the frozen baseline that databases have applied.
process.stdout.write(issuesMysqlDdl());
