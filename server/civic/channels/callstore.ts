/**
 * Persisted IVR call state (S-146): one sqlite row per call, so an in-flight call survives a server restart and a second instance
 * sees the same state. Rows expire (TTL from data/civic/retention-policy.json, default 15 minutes) and are pruned lazily and by
 * the issues sweep. The caller's number is stored encrypted (KeyProvider purpose "ivr-call-phone"); a PIN is never stored.
 * S-74: this table is in the ISSUES store, which holds no persons.id, so the person id and the adults list are stored ENCRYPTED
 * (purpose "ivr-call-person") and rows are matched to a person for erasure through keyed pseudonyms in `person_keys`.
 * Account erasure deletes any call row that names the person (as the caller or among the adults on the shared SIM).
 */
import type { Db } from "../../data";
import { getKeys, registerMigration, registerStoreErasureHookAsync } from "../core";
import { IssueErasure } from "../../data/repos/issueErasure";
import { issuesDb } from "../core/asyncBridge";
import { IvrCalls, type CallRow } from "../../data/repos/ivrCalls";
import { ivrPseudonym } from "../core/pseudonyms";
import { retentionPolicy } from "../issues/media";
import type { Dialect } from "./dialect";

export type IvrState = "welcome" | "who" | "pin" | "category" | "record" | "confirm" | "status" | "survey" | "done" | "goodbye";
export interface Call {
  callId: string; phone: string; state: IvrState; category?: string; referenceId?: string; lastRef?: string; createdAt: number; turns: number;
  adults?: string[]; personId?: string; needsPin?: boolean; verified?: boolean; dialect?: Dialect;
}

const DDL = `
CREATE TABLE IF NOT EXISTS ivr_call (
  call_id TEXT PRIMARY KEY, phone_enc TEXT NOT NULL, state TEXT NOT NULL, category TEXT, reference_id TEXT, last_ref TEXT,
  adults_enc TEXT, person_enc TEXT, person_keys TEXT, needs_pin INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ivr_call_expiry ON ivr_call(expires_at);
`;
registerMigration("channels_ivr_call_001", DDL, "issues");

export const callTtlMs = () => Number(process.env.CIVIC_IVR_CALL_TTL_MS) || retentionPolicy().ivr_call_state_minutes * 60_000;

/** S-151: the dialect column, added idempotently (the 001 migration text is unchanged so its checksum stays valid). */
export const IVR_DIALECT_DDL = "ALTER TABLE ivr_call ADD COLUMN dialect TEXT";

/** Created lazily too, so a router used before migrate() (or after a test DB reset) still works. SQLite bridge only: a MySQL issues store gets both from its schema file. */
const ensured = new WeakMap<object, Promise<void>>(); // the promise, so concurrent first calls share one run (two ALTERs would fail "duplicate column")
async function ensure(d: Db): Promise<Db> {
  if (d.engine !== "sqlite") return d;
  let p = ensured.get(d);
  if (!p) {
    p = (async () => {
      await d.exec(DDL);
      const cols = await d.all<{ name: string }>("PRAGMA table_info(ivr_call)");
      if (!cols.some((c) => c.name === "dialect")) await d.exec(IVR_DIALECT_DDL);
    })();
    ensured.set(d, p);
    p.catch(() => { if (ensured.get(d) === p) ensured.delete(d); });
  }
  await p;
  return d;
}

export interface CallStore {
  get(callId: string, nowMs: number): Promise<Call | null>;
  has(callId: string, nowMs: number): Promise<boolean>;
  put(c: Call): Promise<void>;
  delete(callId: string): Promise<void>;
  prune(nowMs: number): Promise<number>;
}

/** Space-delimited keyed pseudonyms of every person the call names (caller and adults on the SIM), for erasure matching. */
const keysOf = (c: Call): string | null => {
  const ids = [...new Set([...(c.personId ? [c.personId] : []), ...(c.adults ?? [])])];
  return ids.length ? " " + ids.map(ivrPseudonym).join(" ") + " " : null;
};

const calls = async (): Promise<IvrCalls> => new IvrCalls(await ensure(issuesDb())); // makes sure the table and its late column exist

/** The persisted call store on the async data layer (rows survive a restart; expired rows are dropped when read and by the sweep). */
export const callStore: CallStore = {
  async get(callId, nowMs) {
    const store = await calls();
    const r = await store.row(callId);
    if (!r) return null;
    if (r.expires_at <= nowMs) { await store.delete(callId); return null; }
    return {
      callId: r.call_id, phone: getKeys().decrypt("ivr-call-phone", r.phone_enc), state: r.state as IvrState, category: r.category ?? undefined, referenceId: r.reference_id ?? undefined,
      lastRef: r.last_ref ?? undefined, createdAt: r.created_at, turns: r.turns, adults: r.adults_enc ? JSON.parse(getKeys().decrypt("ivr-call-person", r.adults_enc)) : undefined,
      personId: r.person_enc ? getKeys().decrypt("ivr-call-person", r.person_enc) : undefined, needsPin: !!r.needs_pin, verified: !!r.verified, dialect: (r.dialect ?? undefined) as Dialect | undefined,
    };
  },
  async has(callId, nowMs) { return (await this.get(callId, nowMs)) !== null; },
  async put(c) {
    const row: CallRow = {
      call_id: c.callId, phone_enc: getKeys().encrypt("ivr-call-phone", c.phone), state: c.state, category: c.category ?? null, reference_id: c.referenceId ?? null, last_ref: c.lastRef ?? null,
      adults_enc: c.adults ? getKeys().encrypt("ivr-call-person", JSON.stringify(c.adults)) : null, person_enc: c.personId ? getKeys().encrypt("ivr-call-person", c.personId) : null,
      person_keys: keysOf(c), needs_pin: c.needsPin ? 1 : 0, verified: c.verified ? 1 : 0, turns: c.turns, created_at: c.createdAt, expires_at: c.createdAt + callTtlMs(), dialect: c.dialect ?? null,
    };
    await (await calls()).save(row);
  },
  async delete(callId) { await (await calls()).delete(callId); },
  async prune(nowMs) { return (await calls()).prune(nowMs); },
};

/** Creates the call table and its late `dialect` column now (they are otherwise made on first use). */
export async function ensureIvrCallTable(): Promise<void> { await calls(); }

registerStoreErasureHookAsync("issues", "channels.ivr_call", (subjects, tdb) => new IssueErasure(tdb).ivrCalls(subjects));
