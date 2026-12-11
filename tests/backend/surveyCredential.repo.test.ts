import crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { generateKey, type PrivateKey } from "../../server/civic/surveys/blind";
import { AlreadyResponded, NonceReuse, credentialClock, issueCredential, purgeCredentialIdem } from "../../server/civic/surveys/credential";
import { CredentialIdemStore, TurnoutMarks } from "../../server/data/repos/surveyTurnout";
import { mysqlIdentity, sqliteIdentity, type TestDb } from "./identityTestDb";

/**
 * One credential per person and survey, with the retry window, on the data layer (S-252). The mark in has_responded is the single-shot gate;
 * a simultaneous repeat of the SAME request (same nonce and blinded value) gets the SAME signature back, any other repeat is refused.
 */
const T0 = new Date("2026-06-01T10:00:00Z");
const MYSQL_URL = process.env.MYSQL_TEST_URL;
let sk: PrivateKey;
beforeAll(async () => { sk = await generateKey(); });
const blind = () => { const b = crypto.randomBytes(256); b[0] = (b[0] & 0x7f) | 1; return b; }; // below the 2048-bit modulus
const nonce = () => crypto.randomBytes(16).toString("base64url");

function suite(label: string, make: () => Promise<TestDb>): void {
  describe(`credential issuing on ${label} @E2E-348`, { timeout: 120_000 }, () => {
    let h: TestDb;
    beforeEach(async () => { resetDbForTests(); migrate(); credentialClock.now = () => T0; h = await make(); }, 60_000);
    afterEach(async () => { credentialClock.now = () => new Date(); await h.done(); }, 60_000);
    const issue = (who: string, survey: string, b: Buffer, n: string, at = T0) => issueCredential(who, survey, sk, b, n, at, h.db);

    it("issues once; the same request again inside the window replays the same signature", async () => {
      const b = blind(), n = nonce();
      const first = await issue("p1", "s1", b, n);
      expect(first.replayed).toBe(false);
      const again = await issue("p1", "s1", b, n);
      expect(again).toEqual({ blindSignature: first.blindSignature, replayed: true });
      expect(await new TurnoutMarks(h.db).has("p1", "s1")).toBe(true);
      expect(await h.db.get<{ ts: string }>("SELECT ts FROM has_responded WHERE person_id = 'p1'")).toEqual({ ts: "2026-06-01" }); // a day only
      const stored = (await h.db.get<{ sig_enc: string }>("SELECT sig_enc FROM cred_idem"))!.sig_enc;
      expect(stored).toMatch(/^v1\./);
      expect(stored).not.toContain(first.blindSignature);
    });
    it("another request of the same person is refused, a different blinded value under a used nonce too", async () => {
      const n = nonce();
      await issue("p1", "s1", blind(), n);
      await expect(issue("p1", "s1", blind(), n)).rejects.toBeInstanceOf(NonceReuse);
      await expect(issue("p1", "s1", blind(), nonce())).rejects.toBeInstanceOf(AlreadyResponded);
      await expect(issue("p1", "s2", blind(), nonce())).resolves.toMatchObject({ replayed: false }); // another survey is another shot
    });
    it("the same request sent many times at once gives one credential and the same signature to every copy", async () => {
      const b = blind(), n = nonce();
      const r = await Promise.all(Array.from({ length: 8 }, () => issue("p1", "s1", b, n)));
      expect(new Set(r.map((x) => x.blindSignature)).size).toBe(1);
      expect(r.filter((x) => !x.replayed)).toHaveLength(1);
      expect(await h.db.all("SELECT 1 FROM has_responded WHERE person_id = 'p1'")).toHaveLength(1);
      expect(await h.db.all("SELECT 1 FROM cred_idem")).toHaveLength(1);
    });
    it("different requests of one person at once: exactly one is issued", async () => {
      const r = await Promise.allSettled(Array.from({ length: 6 }, () => issue("p1", "s1", blind(), nonce())));
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect((r.filter((x) => x.status === "rejected") as PromiseRejectedResult[]).every((x) => x.reason instanceof AlreadyResponded)).toBe(true);
    });
    it("the retry window ends: the row goes and a late repeat is refused as already responded", async () => {
      const b = blind(), n = nonce();
      await issue("p1", "s1", b, n);
      const late = new Date(T0.getTime() + 11 * 60_000);
      await expect(issue("p1", "s1", b, n, late)).rejects.toBeInstanceOf(AlreadyResponded);
      expect(await h.db.all("SELECT 1 FROM cred_idem")).toHaveLength(0);
      expect(await purgeCredentialIdem(late, h.db)).toBe(0);
    });
    it("erasing a person removes the retry-window rows and keeps no trace in them", async () => {
      await issue("p1", "s1", blind(), nonce()); await issue("p2", "s1", blind(), nonce());
      await new CredentialIdemStore(h.db).erasePerson("p1");
      expect((await h.db.all<{ person_id: string }>("SELECT person_id FROM cred_idem")).map((r) => r.person_id)).toEqual(["p2"]);
    });
  });
}
suite("SQLite", sqliteIdentity);
if (MYSQL_URL) suite("MySQL 8.4", () => mysqlIdentity(MYSQL_URL, "pp_dev3_id_"));
