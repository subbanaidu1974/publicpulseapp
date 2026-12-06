import { describe, expect, it } from "vitest";
import { ConsultationStore } from "../../server/data/repos/consultations";
import { MYSQL_URL, mysqlSurvey, sqliteSurvey, type Handle } from "./surveyDbHelper";

/** Erasure of a person's consultation feedback on the data layer (S-252): same rows removed, and only those, on SQLite and MySQL 8.4. */
const T = "2026-12-01T10:00:00Z";

function suite(label: string, make: () => Promise<Handle>): void {
  describe(`consultation feedback erasure on ${label} @E2E-351`, { timeout: 120_000 }, () => {
    const seed = async (h: Handle) => {
      for (const id of ["c1", "c2"]) {
        await h.db.run("INSERT INTO consultations (id, creator_pseudonym, department, title_en, bill_ref, source_url, status, scope_state, opens_at, closes_at, content_hash, draft_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [id, "pseud", "Dept", "A bill " + id, "B-1", "https://example.org/bill", "open", "AP", T, T, "h", "{}", T]);
      }
    };
    const fb = (h: Handle, id: string, c: string, key: string, clause = 1) =>
      h.db.run("INSERT INTO consultation_feedback (id, consultation_id, clause_n, person_key, stance, tier, net_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", [id, c, clause, key, "support", "verified", "net", T, T]);

    it("removes the rows of the given keys only, across consultations, and says how many", async () => {
      const h = await make();
      try {
        await seed(h);
        await fb(h, "f1", "c1", "k-me"); await fb(h, "f2", "c2", "k-me2"); await fb(h, "f3", "c1", "k-other"); await fb(h, "f4", "c2", "k-other");
        const store = new ConsultationStore(h.db);
        expect((await store.ids()).sort()).toEqual(["c1", "c2"]);
        expect(await store.eraseFeedback(["k-me", "k-me2"])).toBe(2);
        expect((await h.db.all<{ id: string }>("SELECT id FROM consultation_feedback ORDER BY id")).map((r) => r.id)).toEqual(["f3", "f4"]);
        expect(await store.eraseFeedback(["k-me", "k-me2"])).toBe(0); // repeating is harmless
        expect(await store.eraseFeedback([])).toBe(0);
      } finally { await h.done(); }
    });

    it("handles more keys than fit in one statement", async () => {
      const h = await make();
      try {
        await seed(h);
        const keys: string[] = [];
        for (let i = 0; i < 1200; i++) { keys.push("k" + i); await fb(h, "g" + i, "c1", "k" + i, i + 1); }
        await fb(h, "keep", "c2", "k-keep");
        expect(await new ConsultationStore(h.db).eraseFeedback(keys)).toBe(1200);
        expect((await h.db.all<{ id: string }>("SELECT id FROM consultation_feedback")).map((r) => r.id)).toEqual(["keep"]);
      } finally { await h.done(); }
    });
  });
}

suite("SQLite", sqliteSurvey);
if (MYSQL_URL) suite("MySQL 8.4", mysqlSurvey);
