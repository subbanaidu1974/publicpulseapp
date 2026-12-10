import { beforeEach, describe, expect, it } from "vitest";
import { createSessionAsync, getDb, grantRoleAsync, migrate, resetDbForTests, recordConsentAsync } from "../../server/civic/core";
import { checkPin, createPersonAsync, deleteAccountAsync } from "../../server/civic/identity/service";

/** E2E-270: account erasure with its identity-store stage in one async transaction leaves nothing but the emptied person row. */
beforeEach(() => { resetDbForTests(); migrate(); });

/** Rows of every identity table that still mention the person (any text column equal to the id), per table. */
function footprint(id: string): Record<string, number> {
  const d = getDb();
  const out: Record<string, number> = {};
  for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    const cols = (d.prepare(`PRAGMA table_info("${name}")`).all() as { name: string; type: string }[]).filter((c) => !/INT|REAL|BLOB/i.test(c.type));
    if (!cols.length) continue;
    const n = (d.prepare(`SELECT COUNT(*) AS c FROM "${name}" WHERE ${cols.map((c) => `"${c.name}" = ?`).join(" OR ")}`).get(...cols.map(() => id)) as { c: number }).c;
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
    const before = footprint(b);
    expect(before.roles).toBe(2);
    expect(before.sessions).toBe(1);
    expect(before.consents).toBe(2);
    expect(before.pin_failures).toBeGreaterThan(0);
    const other = footprint(a);
    const out = await deleteAccountAsync(b);
    // every identity hook that the modules loaded here register
    expect(out.hooks).toEqual(["core.roles", "identity.has_responded", "identity.pin_failures", "identity.attestations"]);
    expect(out.pending_cross_store).toBe(false);
    expect(footprint(b)).toEqual({ persons: 1 });
    expect(footprint(a)).toEqual(other);
    const row = getDb().prepare("SELECT phone_hash, phone_enc, pin_hash, label, flags, tier, role, deleted_at FROM persons WHERE id = ?").get(b) as Record<string, unknown>;
    expect(row).toMatchObject({ phone_hash: null, phone_enc: null, pin_hash: null, label: null, flags: "[]", tier: "T0", role: "resident" });
    expect(row.deleted_at).toBeTruthy();
    expect((getDb().prepare("SELECT COUNT(*) AS c FROM erasure_outbox").get() as { c: number }).c).toBe(0);
  });

  it("a hook that fails rolls the whole identity stage back and queues nothing", async () => {
    const id = await makePerson("+919876533333");
    const d = getDb();
    d.exec("CREATE TRIGGER fail_roles BEFORE DELETE ON roles BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await expect(deleteAccountAsync(id)).rejects.toThrow("boom");
    d.exec("DROP TRIGGER fail_roles");
    expect(footprint(id).roles).toBe(2);
    expect(footprint(id).sessions).toBe(1);
    expect((d.prepare("SELECT deleted_at FROM persons WHERE id = ?").get(id) as { deleted_at: string | null }).deleted_at).toBeNull();
    expect((d.prepare("SELECT COUNT(*) AS c FROM erasure_outbox").get() as { c: number }).c).toBe(0);
  });
});
