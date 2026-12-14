import { beforeEach, describe, expect, it } from "vitest";
import { createSessionAsync, getDb, grantRoleAsync, migrate, resetDbForTests, recordConsentAsync } from "../../server/civic/core";
import { checkPin, createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";
import { identityDb } from "../../server/civic/core/asyncBridge";

/** E2E-270: account erasure with its identity-store stage in one async transaction leaves nothing but the emptied person row. */
beforeEach(() => { resetDbForTests(); migrate(); });

/** Rows of every identity table that still mention the person (any text column equal to the id), per table. */
async function footprint(id: string): Promise<Record<string, number>> {
  const d = getDb();
  const out: Record<string, number> = {};
  for (const { name } of await identityDb().all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'") as { name: string }[]) {
    const cols = (await identityDb().all(`PRAGMA table_info("${name}")`) as { name: string; type: string }[]).filter((c) => !/INT|REAL|BLOB/i.test(c.type));
    if (!cols.length) continue;
    const n = (await identityDb().get(`SELECT COUNT(*) AS c FROM "${name}" WHERE ${cols.map((c) => `"${c.name}" = ?`).join(" OR ")}`, [...cols.map(() => id)]) as { c: number }).c;
    if (n) out[name] = n;
  }
  return out;
}

async function makePerson(phone: string): Promise<string> {
  const p = await createPersonAsync({ phone, pin: "4821", label: "తెలుగు", consentVersion: "v1" });
  await recordConsentAsync(p.id, "household_invite", "v1");
  await createSessionAsync(p.id, { label: "test" });
  await grantRoleAsync("system", p.id, "moderator");
  await grantRoleAsync("system", p.id, "officer", "AP-01", "రోడ్లు");
  for (let i = 0; i < 2; i++) await checkPin(p, "0000", new Date(), "src-1"); // pin failure rows
  return p.id;
}

describe("account erasure on the async data layer @E2E-270", () => {
  it("leaves nothing but the emptied person row, and leaves another person alone", async () => {
    const a = await makePerson("+919876511111");
    const b = await makePerson("+919876522222");
    const before = await footprint(b);
    expect(before.roles).toBe(2);
    expect(before.sessions).toBe(1);
    expect(before.consents).toBe(2);
    expect(before.pin_failures).toBeGreaterThan(0);
    const other = await footprint(a);
    const out = await deleteAccountAsync(b);
    // every identity hook that the modules loaded here register
    expect(out.hooks).toEqual(["core.roles", "identity.has_responded", "identity.pin_failures", "identity.attestations"]);
    expect(out.pending_cross_store).toBe(false);
    expect(await footprint(b)).toEqual({ persons: 1 });
    expect(await footprint(a)).toEqual(other);
    const row = await identityDb().get("SELECT phone_hash, phone_enc, pin_hash, label, flags, tier, role, deleted_at FROM persons WHERE id = ?", [b]) as Record<string, unknown>;
    expect(row).toMatchObject({ phone_hash: null, phone_enc: null, pin_hash: null, label: null, flags: "[]", tier: "T0", role: "resident" });
    expect(row.deleted_at).toBeTruthy();
    expect((await identityDb().get("SELECT COUNT(*) AS c FROM erasure_outbox") as { c: number }).c).toBe(0);
  });

  it("a hook that fails rolls the whole identity stage back and queues nothing", async () => {
    const id = await makePerson("+919876533333");
    const d = getDb();
    await identityDb().exec("CREATE TRIGGER fail_roles BEFORE DELETE ON roles BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await expect(deleteAccountAsync(id)).rejects.toThrow("boom");
    await identityDb().exec("DROP TRIGGER fail_roles");
    expect((await footprint(id)).roles).toBe(2);
    expect((await footprint(id)).sessions).toBe(1);
    expect((await identityDb().get("SELECT deleted_at FROM persons WHERE id = ?", [id]) as { deleted_at: string | null }).deleted_at).toBeNull();
    expect((await identityDb().get("SELECT COUNT(*) AS c FROM erasure_outbox") as { c: number }).c).toBe(0);
  });
});
