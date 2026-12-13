process.env.CIVIC_DB = ":memory:";
const { identityMysqlDdl } = await import("./identity-schema-lib");

// Prints the MySQL translation of the identity store as the code creates it today, to help write an entry in server/data/schema/upgrades.ts
// (S-256). It writes nothing: identity.mysql.sql is the frozen baseline that databases have applied.
process.stdout.write(identityMysqlDdl());
