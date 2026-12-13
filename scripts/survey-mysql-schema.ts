process.env.CIVIC_DB = ":memory:";
const { surveyMysqlDdl } = await import("./survey-schema-lib");

// Prints the MySQL translation of the survey store as the code creates it today, to help write an entry in server/data/schema/upgrades.ts
// (S-256). It writes nothing: survey.mysql.sql is the frozen baseline that databases have applied.
process.stdout.write(surveyMysqlDdl());
