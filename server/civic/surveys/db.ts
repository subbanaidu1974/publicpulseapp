/**
 * The survey store on the async data layer (S-252): the handle, a transaction helper that writes the audit entries of an action once the action
 * has committed, and the one new table the port needs (a lock row, so counted limits cannot be passed by two servers at once).
 */
import { auditAsync, registerMigration, type audit } from "../core";
import { surveyDb } from "../core/asyncBridge";
import { DbError, type Db } from "../../data";

registerMigration("survey_002_locks", "CREATE TABLE survey_lock (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);", "survey");

let override: Db | null = null;
/** Tests run the services against another engine (MySQL); null restores the SQLite survey store. */
export function setSurveyDb(db: Db | null): void { override = db; }
/** The survey store. Until the cutover (S-256) this is the same SQLite connection the remaining synchronous code uses. */
export const sdb = (): Db => override ?? surveyDb();

export type AuditFn = typeof audit;
/**
 * One survey-store transaction. Audit entries handed to `log` are written with auditAsync AFTER the commit (the audit log is another store,
 * so it cannot be part of the transaction): a refused, failed or rolled back action leaves no audit row. An audit write that fails reaches
 * the caller as an error, and the committed action stays.
 * An error thrown by `fn` reaches the caller unchanged on both engines. The callback must use `tx` only, never sdb() (the SQLite queue
 * would wait for itself), and must not await network, disk or timers.
 */
export async function surveyTx<T>(fn: (tx: Db, log: AuditFn) => Promise<T>, db: Db = sdb()): Promise<T> {
  let held: Parameters<AuditFn>[] = [];
  const out = await txKeepingErrors(db, (tx) => {
    held = []; // a transaction that is run again (deadlock) hands over only the entries of the run that committed
    return fn(tx, (...entry) => { held.push(entry); });
  });
  for (const entry of held) await auditAsync(...entry);
  return out;
}

/**
 * `db.tx`, but an error the callback threw reaches the caller unchanged on both engines (the MySQL adapter rethrows everything as DbError;
 * a caller's own error class, such as "already responded", is handed back).
 */
export async function txKeepingErrors<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  let thrown: unknown;
  try {
    return await db.tx(async (tx) => {
      try { return await fn(tx); }
      catch (e) { thrown = e; throw e; }
    });
  } catch (e) {
    if (e instanceof DbError && e.cause_ === thrown && thrown !== undefined && !(thrown instanceof DbError)) throw thrown;
    throw e;
  }
}

/** Take a row lock named `name` until the surrounding transaction ends. Call it first, before any plain read of the transaction. */
export async function lockInTx(tx: Db, name: string): Promise<void> {
  await tx.upsert("survey_lock", { name, n: 0 }, ["name"], "none");
  await tx.get(tx.forUpdate("SELECT n FROM survey_lock WHERE name = ?"), [name]);
}
