import { beforeEach, describe, expect, it } from "vitest";
import { migrate as migrateCivic, resetDbForTests } from "../../server/civic/core";
import { checkPin, createPersonAsync, getPersonAsync } from "../../server/civic/identity/service";
import { PinFailureStore, settlePinAttempt, type PinAttempt } from "../../server/data/repos/pinFailures";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/** The wrong-PIN streak is one transaction (S-250): attempts arriving at once are counted one after another. */
const NOW = Date.UTC(2026, 11, 5, 10);
const attempt = (o: Partial<PinAttempt> = {}): PinAttempt => ({ personId: "p", sourceKey: "src", good: false, now: NOW, ceilingKey: "ceil", ceilingWindowMs: 3_600_000, ceiling: 100, lockoutAfter: 5, lockoutMs: 1_800_000, ...o });
const tally = (xs: string[]): Record<string, number> => xs.reduce<Record<string, number>>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});

function suite(label: string, make: () => Promise<TestDb>): void {
  describe(`wrong-PIN streak on ${label} (S-250) @E2E-311`, { timeout: 120_000 }, () => {
    it("twelve wrong PINs at once from one source: four are plain wrong, one locks, the rest find it locked", async () => {
      const { db, done } = await make();
      try {
        const out = await Promise.all(Array.from({ length: 12 }, () => settlePinAttempt(db, attempt())));
        expect(tally(out.map((o) => o.result))).toEqual({ wrong: 4, just_locked: 1, locked: 7 });
        expect(await new PinFailureStore(db).row("p", "src")).toMatchObject({ failed: 5, locked_until: new Date(NOW + 1_800_000).toISOString() });
        expect(await db.all("SELECT * FROM rate_events")).toHaveLength(5);
        expect((await settlePinAttempt(db, attempt({ good: true }))).result).toBe("locked");
        const later = NOW + 1_800_001;
        expect(await settlePinAttempt(db, attempt({ now: later }))).toEqual({ result: "wrong", failed: 1 });
        expect(await settlePinAttempt(db, attempt({ now: later, good: true }))).toEqual({ result: "ok", failed: 0 });
      } finally { await done(); }
    });

    it("the per-person ceiling stops sources that never signed in, and lets a known source through", async () => {
      const { db, done } = await make();
      try {
        expect((await settlePinAttempt(db, attempt({ sourceKey: "owner", good: true, ceiling: 2 }))).result).toBe("ok");
        for (const s of ["a", "b"]) expect((await settlePinAttempt(db, attempt({ sourceKey: s, ceiling: 2 }))).result).toBe("wrong");
        expect((await settlePinAttempt(db, attempt({ sourceKey: "c", ceiling: 2 }))).result).toBe("limited");
        expect((await settlePinAttempt(db, attempt({ sourceKey: "c", good: true, ceiling: 2 }))).result).toBe("limited");
        expect((await settlePinAttempt(db, attempt({ sourceKey: "owner", good: true, ceiling: 2 }))).result).toBe("ok");
      } finally { await done(); }
    });
  });
}

suite("SQLite", sqliteIdentity);
const url = process.env.MYSQL_TEST_URL;
if (url) suite("MySQL", () => mysqlIdentity(url));

describe("checkPin under simultaneous guesses (S-250) @E2E-311", () => {
  beforeEach(() => { resetDbForTests(); migrateCivic(); });
  it("locks the source once however many wrong PINs arrive together, and the right PIN sent after them is refused", async () => {
    const p = await createPersonAsync({ phone: "+919848000311", pin: "739164", consentVersion: "v1" });
    const results = await Promise.all(Array.from({ length: 10 }, async () => checkPin((await getPersonAsync(p.id))!, "000001", new Date(), "guesser")));
    expect(tally(results)).toEqual({ wrong: 4, just_locked: 1, locked: 5 });
    expect(await checkPin((await getPersonAsync(p.id))!, "739164", new Date(), "guesser")).toBe("locked");
    expect(await checkPin((await getPersonAsync(p.id))!, "739164", new Date(), "owner-device")).toBe("ok");
  });
});
