/**
 * Which database each store runs on, settled once at server start (S-253, S-256). The order matters: nothing may migrate a SQLite file before
 * every MySQL check has passed, for the audit log and every requested store. A refused start then leaves the previous release able to start.
 */
import { assertAuditNotCutOver, probeAuditHead, recordAuditCutover } from "../../data/auditCutoverGuard";
import { MysqlDb, mysqlConfigFromEnv, type Db, type SecretEnv } from "../../data";
import { auditStoreModeFromEnv, enableAuditStore, peekAuditHead, type AuditSwitchResult } from "./auditSwitch";
import { checkStores, enableStores, type StoreSwitchResult } from "./storeSwitch";
import type { SwitchableStore } from "./switchedStores";

/** `audit` and `open` are for tests: already open handles instead of the MySQL databases of the settings. */
export async function startStorage(opts: { env?: SecretEnv; audit?: { db: Db; redactDb: Db }; open?: (s: SwitchableStore) => Db } = {}): Promise<{ audit: AuditSwitchResult; stores: StoreSwitchResult }> {
  const env = opts.env ?? process.env;
  await checkStores({ env, open: opts.open }); // before the audit switch, which migrates the SQLite files once its own checks pass
  // A start with PP_AUDIT_STORE dropped AFTER the cutover would write into the frozen SQLite file and fork the chain: refused.
  await assertAuditNotCutOver({
    env,
    mode: auditStoreModeFromEnv(env),
    legacyHead: peekAuditHead,
    probe: async () => { const cfg = mysqlConfigFromEnv("audit", env); if (!cfg) return null; const db = new MysqlDb({ ...cfg, poolSize: 1 }); try { return await probeAuditHead(db); } finally { await db.close().catch(() => undefined); } },
  });
  const audit = await enableAuditStore({ env, ...opts.audit });
  const stores = await enableStores({ env, open: opts.open });
  // recorded only now: a start refused by a store check leaves no record, so it can be undone by restoring the settings
  if (audit.mode === "data" && audit.head) recordAuditCutover(audit.head, env);
  return { audit, stores };
}
