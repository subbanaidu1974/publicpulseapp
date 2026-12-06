import { beforeEach, describe, expect, it } from "vitest";
import {
  audit, collectErasureSubjects, drainErasureOutboxAsync, enqueueStoreErasure, getDb, getStore, migrate, pendingErasureCountAsync, registerErasureSubjects,
  registerErasureSubjectsAsync, registerStoreErasureHook, registerStoreErasureHookAsync, resetDbForTests, runErasureHooksAsync, runInStore, verifyAuditChain,
} from "../../server/civic/core";
import { createPerson, deleteAccountAsync } from "../../server/civic/identity/service";

/**
 * S-250: the cross-store part of an erasure can run on the data layer. Test hooks stand in for the modules, which add their twins when their
 * stores are ported. A store's hooks, with and without a twin, still stand or fall together.
 */
let failSecond = false;
const ran: string[] = [];
const issues = () => getStore("issues");
const names = () => (issues().prepare("SELECT name FROM zz_erase ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const auditActions = () => (getStore("audit").prepare("SELECT action FROM audit_log ORDER BY seq").all() as { action: string }[]).map((r) => r.action);
const outbox = () => getDb().prepare("SELECT attempts, last_error, stores_done FROM erasure_outbox").all() as { attempts: number; last_error: string | null; stores_done: number }[];

registerStoreErasureHook("issues", "zz.first", () => { throw new Error("the synchronous twin must not run on the async path"); });
registerStoreErasureHookAsync("issues", "zz.first", async (subjects, db) => {
  ran.push("first");
  for (const s of subjects) await db.run("DELETE FROM zz_erase WHERE name = ?", [s]);
});
// No twin: runs synchronously inside the same transaction, including a nested transaction and an audit entry of its own.
registerStoreErasureHook("issues", "zz.second", () => {
  ran.push("second");
  runInStore("issues", () => { issues().prepare("DELETE FROM zz_erase WHERE name = 'second'").run(); audit("system", "zz.erased", "zz:second"); });
  if (failSecond) throw new Error("boom in the second hook");
});

beforeEach(() => {
  resetDbForTests(); migrate(); failSecond = false; ran.length = 0;
  issues().exec("CREATE TABLE zz_erase (name TEXT PRIMARY KEY); INSERT INTO zz_erase VALUES ('mine'), ('second'), ('other');");
});

describe("store erasure hooks on the data layer (S-250) @E2E-305", () => {
  it("an async twin needs the synchronous hook first", () => {
    expect(() => registerStoreErasureHookAsync("issues", "zz.unknown", async () => undefined)).toThrow("register the synchronous issues store erasure hook first");
    expect(() => registerStoreErasureHookAsync("survey", "zz.first", async () => undefined)).toThrow("register the synchronous survey store erasure hook first");
    expect(() => registerErasureSubjectsAsync("zz.nobody", async () => [])).toThrow("register the synchronous erasure subject provider first");
  });

  it("works the outbox: twins run, hooks without one run in the same transaction, the row goes", async () => {
    enqueueStoreErasure("p1", ["mine"]);
    const r = await drainErasureOutboxAsync();
    expect(r).toMatchObject({ done: 1, failed: 0, storeHooks: ["zz.first", "zz.second"] });
    expect(ran).toEqual(["first", "second"]);
    expect(names()).toEqual(["other"]);
    expect(await pendingErasureCountAsync()).toBe(0);
    expect(auditActions()).toContain("zz.erased");
    expect(verifyAuditChain().ok).toBe(true);
  });

  it("a failing hook rolls its whole store back, drops its audit entries, keeps the row, and the next run finishes it", async () => {
    enqueueStoreErasure("p1", ["mine"]);
    failSecond = true;
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 0, failed: 1 });
    expect(names()).toEqual(["mine", "other", "second"]); // the twin's delete was undone too
    expect(outbox()).toEqual([{ attempts: 1, last_error: "boom in the second hook", stores_done: 0 }]);
    expect(auditActions()).not.toContain("zz.erased");
    // The store is not left inside a transaction: a normal one still works.
    runInStore("issues", () => issues().prepare("INSERT INTO zz_erase VALUES ('later')").run());
    failSecond = false;
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 1, failed: 0 });
    expect(names()).toEqual(["later", "other"]);
  });

  it("two drains at once work a row once", async () => {
    enqueueStoreErasure("p1", ["mine"]);
    const [a, b] = await Promise.all([drainErasureOutboxAsync(), drainErasureOutboxAsync()]);
    expect(a.done + b.done).toBe(1);
    expect(a.failed + b.failed).toBe(0);
    expect(ran).toEqual(["first", "second"]);
  });

  it("account deletion uses the twins and the subjects read inside its transaction", async () => {
    registerErasureSubjects("zz.subjects", () => []);
    registerErasureSubjectsAsync("zz.subjects", async (personId, db) => ((await db.get("SELECT id FROM persons WHERE id = ? AND deleted_at IS NULL", [personId])) ? ["mine"] : []));
    const p = createPerson({ phone: "+919876544444", pin: "4821", consentVersion: "v1" });
    expect(collectErasureSubjects(p.id)).toEqual([]);
    const r = await deleteAccountAsync(p.id);
    expect(r.pending_cross_store).toBe(false);
    expect(r.hooks).toEqual(expect.arrayContaining(["core.roles", "zz.first", "zz.second"]));
    expect(names()).toEqual(["other"]);
    expect(await runErasureHooksAsync("nobody")).toEqual(expect.arrayContaining(["zz.first", "zz.second"]));
  });
});
