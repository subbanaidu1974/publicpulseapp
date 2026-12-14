/**
 * Runs the identity, issues and survey stores on the async data layer's MySQL database instead of the SQLite files (S-250 to S-252, S-256).
 * One switch per store, each off by default:
 *
 *   PP_IDENTITY_STORE, PP_ISSUES_STORE, PP_SURVEY_STORE     unset, empty or "sqlite": today's behaviour.  "data": the database of PP_DB_<STORE>_URL.
 *
 * The start is refused (nothing is switched) when
 *   - the URL is missing or the database cannot be reached;
 *   - a MySQL migration of this release is missing there or was edited after it was applied (run the db:migrate job);
 *   - a table of the SQLite store is missing there, or its columns differ (a database that a newer release has migrated may have more
 *     columns, each nullable or with a default, so that the release before it can be put back);
 *   - the store is switched for the FIRST time and the database is not an exact copy of the SQLite file (`npm run cutover`);
 *   - a store that was switched before is not asked for again. Its SQLite file has been frozen since then: writing to it would split the data.
 * The last one rests on a marker file beside the store files (PP_STORE_CUTOVER_MARKER), written after a successful first switch.
 *
 * A refused start leaves the schema of every SQLite file as it was: all checks read the files (or a migrated copy, previewStore) and the
 * migrations run only after they pass. Otherwise the previous release, which compares columns exactly, would refuse too.
 *
 * SQLite migrations do not reach a switched store. Their MySQL counterparts (server/data/schema/upgrades.ts) are applied by the db:migrate job.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MysqlDb, SqliteDb, mysqlConfigFromEnv, type Db, type SecretEnv } from "../../data";
import { migrationGaps } from "../../data/migrate";
import { expectedMigrations } from "../../data/schema/upgrades";
import { schemaGaps, verifyStore } from "../../data/cutover";
import { observeDb } from "../../data/observe";
import { migrate } from "./index";
import { previewStore, storeFile } from "./stores";
import { useStoreDb, type SwitchableStore } from "./switchedStores";

export const SWITCHABLE: SwitchableStore[] = ["identity", "issues", "survey"];
const variable = (s: SwitchableStore): string => `PP_${s.toUpperCase()}_STORE`;

export class StoreSwitchRefused extends Error {
  constructor(message: string) { super(`store switch refused: ${message}. The server does not start.`); this.name = "StoreSwitchRefused"; }
}

/** The stores the environment asks to run on the data layer. */
export function requestedStores(env: SecretEnv = process.env): SwitchableStore[] {
  return SWITCHABLE.filter((s) => {
    const v = (env[variable(s)] ?? "").trim().toLowerCase();
    if (v === "data") return true;
    if (v === "" || v === "sqlite") return false;
    throw new StoreSwitchRefused(`${variable(s)} must be "data" or "sqlite" (or unset), not "${v.slice(0, 20)}"`);
  });
}

export const storeMarkerPath = (env: SecretEnv = process.env): string =>
  path.resolve(env.PP_STORE_CUTOVER_MARKER?.trim() || path.join(path.dirname(storeFile("identity")), "store-cutover.json"));

/** store name -> when it was first switched. An unreadable marker refuses the start rather than being treated as empty. */
export function readStoreMarker(env: SecretEnv = process.env): Partial<Record<SwitchableStore, string>> {
  const file = storeMarkerPath(env);
  if (!fs.existsSync(file)) return {};
  try {
    const j: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) return j as Partial<Record<SwitchableStore, string>>;
  } catch { /* refused below */ }
  throw new StoreSwitchRefused(`the store marker ${file} cannot be read; find out what was switched before removing it`);
}

export interface StoreSwitchResult { switched: SwitchableStore[]; close: () => Promise<void> }

interface SwitchOptions { env?: SecretEnv; open?: (s: SwitchableStore) => Db; now?: () => Date }

/** What `env` asks for, after refusing to drop a store that was switched before. */
function asked(env: SecretEnv): { wanted: SwitchableStore[]; marker: Partial<Record<SwitchableStore, string>> } {
  const wanted = requestedStores(env);
  const marker = readStoreMarker(env);
  const dropped = SWITCHABLE.filter((s) => marker[s] && !wanted.includes(s));
  if (dropped.length) {
    throw new StoreSwitchRefused(`${dropped.map((s) => `the ${s} store was moved to the data layer at ${marker[s]}`).join(", ")}; set ${dropped.map((s) => variable(s) + "=data").join(" and ")} (and its PP_DB_ variables). Its SQLite file is frozen`);
  }
  return { wanted, marker };
}

/**
 * Opens the database of every store asked for and checks it. The MySQL migrations of ALL of them are looked at first, then tables and contents.
 * No SQLite file is changed. Returns the open handles; on a refusal closes them and throws.
 */
async function openChecked(wanted: SwitchableStore[], marker: Partial<Record<SwitchableStore, string>>, env: SecretEnv, open?: (s: SwitchableStore) => Db): Promise<Map<SwitchableStore, Db>> {
  const opened = new Map<SwitchableStore, Db>();
  const newer = new Set<SwitchableStore>(); // migrated by a newer release than this one: we are being rolled back to
  try {
    for (const store of wanted) {
      let db: Db;
      if (open) db = open(store);
      else {
        const cfg = mysqlConfigFromEnv(store, env);
        if (!cfg) throw new StoreSwitchRefused(`${variable(store)}=data but PP_DB_${store.toUpperCase()}_URL is not set`);
        db = new MysqlDb(cfg);
      }
      opened.set(store, db);
      let state: Awaited<ReturnType<typeof migrationGaps>>;
      try { state = await migrationGaps(db, expectedMigrations(store)); } catch (e) { throw new StoreSwitchRefused(`the ${store} database cannot be read, or has never been migrated (${String((e as Error).message).slice(0, 120)}); run the database migration job (db:migrate)`); }
      if (state.drift.length) throw new StoreSwitchRefused(`the ${store} database applied a different version of these migrations: ${state.drift.join(", ")}. An applied migration was edited: find out why before going on`);
      if (state.pending.length) throw new StoreSwitchRefused(`the ${store} database is behind this release (not applied: ${state.pending.slice(0, 5).join(", ")}); run the database migration job (db:migrate) and start again`);
      if (state.unknown.length) newer.add(store);
    }
    for (const [store, db] of opened) {
      // a copy holds personal data, so it is made beside the store files (same protection) and removed at once
      const beside = storeFile(store) === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(storeFile(store)));
      fs.mkdirSync(beside, { recursive: true });
      const scratch = fs.mkdtempSync(path.join(beside, ".switch-check-"));
      try {
        const source = SqliteDb.open(previewStore(store, scratch), { readOnly: true });
        try {
          let gaps: string[];
          try { gaps = await schemaGaps(source, db, { newerTarget: newer.has(store) }); } catch (e) { throw new StoreSwitchRefused(`the ${store} database cannot be read (${String((e as Error).message).slice(0, 120)})`); }
          if (gaps.length) throw new StoreSwitchRefused(`the ${store} database does not have this release's schema: ${gaps.slice(0, 5).join("; ")}`);
          if (!marker[store]) {
            const v = await verifyStore({ store, source, target: db });
            if (!v.ok) throw new StoreSwitchRefused(`the ${store} database is not a copy of the SQLite store (different: ${v.differing.slice(0, 5).join(", ")}); copy it first with npm run cutover`);
          }
        } finally { await source.close(); }
      } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    }
    return opened;
  } catch (e) {
    for (const d of opened.values()) await d.close().catch(() => undefined);
    throw e;
  }
}

/** Every refusal `enableStores` can give, without switching or changing anything (server start: before the audit switch). */
export async function checkStores(opts: SwitchOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const { wanted, marker } = asked(env);
  for (const d of (await openChecked(wanted, marker, env, opts.open)).values()) await d.close().catch(() => undefined);
}

/** Does the switches `env` asks for, all or none. `open` is for tests; a real start opens MySQL from PP_DB_<STORE>_URL. */
export async function enableStores(opts: SwitchOptions = {}): Promise<StoreSwitchResult> {
  const env = opts.env ?? process.env;
  const { wanted, marker } = asked(env);
  if (!wanted.length) return { switched: [], close: async () => undefined };

  const opened = await openChecked(wanted, marker, env, opts.open);
  const close = async () => { for (const d of opened.values()) await d.close().catch(() => undefined); };
  try {
    migrate(); // every check has passed: now the SQLite side may move to this release's schema
    const at = (opts.now ?? (() => new Date()))().toISOString();
    for (const [store, db] of opened) { useStoreDb(store, observeDb(db, { store })); marker[store] ??= at; }
    const file = storeMarkerPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
    return { switched: wanted, close };
  } catch (e) {
    await close();
    throw e;
  }
}
