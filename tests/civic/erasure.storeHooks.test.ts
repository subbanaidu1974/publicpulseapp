import { beforeEach, describe, expect, it } from "vitest";
import { auditAsync, collectErasureSubjectsAsync, drainErasureOutboxAsync, enqueueStoreErasureAsync, getStore, migrate, pendingErasureCountAsync, registerErasureSubjectsAsync, registerStoreErasureHookAsync, resetDbForTests, runErasureHooksAsync, verifyAuditChain } from "../../server/civic/core";
import { createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import { auditDb, identityDb, issuesDb } from "../../server/civic/core/asyncBridge";

/** S-250: the cross-store part of an erasure. Test hooks stand in for the modules. A store's hooks stand or fall together. */
let failSecond = false;
const ran: string[] = [];
const issues = () => getStore("issues");
const names = async () => (await issuesDb().all("SELECT name FROM zz_erase ORDER BY name") as { name: string }[]).map((r) => r.name);
const auditActions = async () => (await auditDb().all("SELECT action FROM audit_log ORDER BY seq") as { action: string }[]).map((r) => r.action);
const outbox = async () => await identityDb().all("SELECT attempts, last_error, stores_done FROM erasure_outbox") as { attempts: number; last_error: string | null; stores_done: number }[];
const queue = () => enqueueStoreErasureAsync("p1", ["mine"], identityDb());

registerStoreErasureHookAsync("issues", "zz.first", async (subjects, db) => {
  ran.push("first");
  for (const s of subjects) await db.run("DELETE FROM zz_erase WHERE name = ?", [s]);
});
// The second hook of the same store, with a nested transaction and an audit entry of its own once its work is done.
registerStoreErasureHookAsync("issues", "zz.second", async (_subjects, db) => {
  ran.push("second");
  await db.tx(async (t) => { await t.run("DELETE FROM zz_erase WHERE name = 'second'"); });
  if (failSecond) throw new Error("boom in the second hook");
  await auditAsync("system", "zz.erased", "zz:second");
});

beforeEach(async () => {
  resetDbForTests(); migrate(); failSecond = false; ran.length = 0;
  await issuesDb().exec("CREATE TABLE zz_erase (name TEXT PRIMARY KEY); INSERT INTO zz_erase VALUES ('mine'), ('second'), ('other');");
});

describe("store erasure hooks on the data layer (S-250) @E2E-305", () => {
  it("@E2E-415 a store hook is never registered for the identity store, and registering a name again keeps one hook in its place", async () => {
    expect(() => registerStoreErasureHookAsync("identity", "zz.wrong", async () => undefined)).toThrow("registerErasureHookAsync");
    let replaced = 0;
    registerStoreErasureHookAsync("issues", "zz.third", async () => { throw new Error("the replaced hook must not run"); });
    registerStoreErasureHookAsync("issues", "zz.third", async () => { replaced++; });
    await queue();
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 1, storeHooks: ["zz.first", "zz.second", "zz.third"] });
    expect(replaced).toBe(1);
    registerStoreErasureHookAsync("issues", "zz.third", async () => undefined);
  });

  it("works the outbox: the hooks run in one transaction and the row goes", async () => {
    await queue();
    const r = await drainErasureOutboxAsync();
    expect(r).toMatchObject({ done: 1, failed: 0 });
    expect(r.storeHooks.slice(0, 2)).toEqual(["zz.first", "zz.second"]);
    expect(ran).toEqual(["first", "second"]);
    expect(await names()).toEqual(["other"]);
    expect(await pendingErasureCountAsync()).toBe(0);
    expect(await auditActions()).toContain("zz.erased");
    expect(verifyAuditChain().ok).toBe(true);
  });

  it("a failing hook rolls its whole store back, keeps the row, and the next run finishes it", async () => {
    await queue();
    failSecond = true;
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 0, failed: 1 });
    expect(await names()).toEqual(["mine", "other", "second"]); // the first hook's delete was undone too
    expect(await outbox()).toEqual([{ attempts: 1, last_error: "boom in the second hook", stores_done: 0 }]);
    expect(await auditActions()).not.toContain("zz.erased");
    // The store is not left inside a transaction: a normal one still works.
    await issuesDb().tx(async (t) => { await t.run("INSERT INTO zz_erase VALUES ('later')"); });
    failSecond = false;
    expect(await drainErasureOutboxAsync()).toMatchObject({ done: 1, failed: 0 });
    expect(await names()).toEqual(["later", "other"]);
  });

  it("two drains at once work a row once", async () => {
    await queue();
    const [a, b] = await Promise.all([drainErasureOutboxAsync(), drainErasureOutboxAsync()]);
    expect(a.done + b.done).toBe(1);
    expect(a.failed + b.failed).toBe(0);
    expect(ran).toEqual(["first", "second"]);
  });

  it("account deletion uses the subjects read inside its transaction, before the person is wiped", async () => {
    registerErasureSubjectsAsync("zz.subjects", async (personId, db) => ((await db.get("SELECT id FROM persons WHERE id = ? AND deleted_at IS NULL", [personId])) ? ["mine"] : []));
    const p = await createPersonAsync({ phone: "+919876544444", pin: "4821", consentVersion: "v1" });
    expect(await identityDb().tx((t) => collectErasureSubjectsAsync(p.id, t))).toContain("mine");
    const r = await deleteAccountAsync(p.id);
    expect(r.pending_cross_store).toBe(false);
    expect(r.hooks).toEqual(expect.arrayContaining(["core.roles", "zz.first", "zz.second"]));
    expect(await names()).toEqual(["other"]);
    expect(await runErasureHooksAsync("nobody")).toEqual(expect.arrayContaining(["zz.first", "zz.second"]));
  });
});
