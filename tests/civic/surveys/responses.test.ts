/**
 * S-30 (@E2E-39) the response store: no timestamps, no person link, separate store from has_responded, shuffled batches, crash-safe journal.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { STORE_TABLES, storeFile } from "../../../server/civic/core";
import { ownerOfTable } from "../../../server/civic/core/stores";
import {
  afterEnqueueAsync, enqueueResponseAsync, flushResponsesAsync, pendingResponses, responseCounts, setBatching, stopResponseTimer, validateAnswers, ResponseInvalid, type ResponseRecord,
} from "../../../server/civic/surveys/responses";
import { GOOD_ANSWERS, GOOD_STRATA, call, freshWorld, getCredential, mkPerson, mkSurvey, serve, useSurveys } from "./helpers";
import { identityDb, surveyDb } from "../../../server/civic/core/asyncBridge";
import { ON_MYSQL, columns, countContaining, tableNames } from "../mysqlapp/tables";

let srv: Server, base: string;
beforeEach(async () => { await freshWorld(); const s = await serve(); srv = s.s; base = s.base; });
afterEach(() => { srv.close(); stopResponseTimer(); setBatching(null); delete process.env.CIVIC_DB; });

const rec = (n: number, kind: "app" | "assisted" = "app"): ResponseRecord => ({ survey_id: "s1", answers: { n }, strata: { age_band: "25-34", gender: "F", tier: "T1", quality: "normal", mandal: "DEMO-M-KLP" }, kind });
const cols = (store: "survey" | "identity", table: string) => columns(store === "survey" ? surveyDb() : identityDb(), table);

describe("schema: nothing in a response row can join it to a person or a time", () => {
  const TABLES = ["survey_response", "survey_response_assisted", "response_journal", "spent_token"];

  it("@E2E-39 no timestamp-like or person-like column in any response-side table; the primary key is a text uuid, WITHOUT ROWID, no autoincrement", async () => {
    for (const t of TABLES) {
      const names = (await cols("survey", t)).map((c) => c.name);
      for (const n of names) expect(n, `${t}.${n}`).not.toMatch(/(^|_)(at|ts|time|date|day|epoch|created|updated|seq|person|user|phone|ip|session|account)(_|$)/i);
      if (ON_MYSQL) {
        const made = await surveyDb().all("SELECT extra AS e, column_default AS d FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [t]) as { e: string; d: string | null }[];
        for (const c of made) expect(`${c.e} ${c.d}`, t).not.toMatch(/auto_increment|CURRENT_|on update/i);
        continue;
      }
      const sql = (await surveyDb().get("SELECT sql FROM sqlite_master WHERE name = ?", [t]) as { sql: string }).sql;
      expect(sql, t).toMatch(/WITHOUT ROWID/i);
      expect(sql, t).not.toMatch(/AUTOINCREMENT|INTEGER PRIMARY KEY/i);
      expect(sql, t).not.toMatch(/DEFAULT\s*\(?\s*(CURRENT_|datetime|strftime)/i);
    }
    for (const t of ["survey_response", "survey_response_assisted", "response_journal"]) {
      const pk = (await cols("survey", t)).filter((c) => c.pk);
      expect(pk.map((c) => `${c.name}:${c.type}`)).toEqual([ON_MYSQL ? "id:varchar" : "id:TEXT"]);
    }
  });

  it("@E2E-39 has_responded and the responses live in DIFFERENT stores (different files) with disjoint tables", async () => {
    expect(ownerOfTable("has_responded")).toBe("identity");
    for (const t of [...TABLES, "survey_signing_key"]) expect(ownerOfTable(t), t).toBe("survey");
    expect(ownerOfTable("cred_idem")).toBe("identity");
    const identity = await tableNames(identityDb()), survey = await tableNames(surveyDb());
    expect(identity).toContain("has_responded");
    expect(identity).not.toContain("survey_response");
    expect(survey).toContain("survey_response");
    expect(survey).not.toContain("has_responded");
    expect(survey).not.toContain("persons");
    for (const t of TABLES) expect(STORE_TABLES.identity).not.toContain(t);
    process.env.CIVIC_DB = "C:/tmp/civic-x/"; // a directory base: every store is its own file
    expect(storeFile("identity")).not.toBe(storeFile("survey"));
    expect(storeFile("survey")).toMatch(/survey\.db$/);
  });

  it("@E2E-39 after a real flow no value in the survey store contains the person id, the token, the prefix or the signature", async () => {
    const s = mkSurvey(); useSurveys(s);
    const who = await mkPerson();
    const c = await getCredential(base, who, s.id);
    await call(base, "POST", `/${s.id}/respond`, { body: { ...c.redeem, answers: GOOD_ANSWERS, strata: GOOD_STRATA } });
    await flushResponsesAsync();
    const needles = [who.id, who.token, c.redeem!.token, c.redeem!.prefix, c.redeem!.signature, Buffer.from(c.redeem!.token, "base64url").toString("hex")];
    for (const t of await tableNames(surveyDb())) for (const col of await cols("survey", t)) for (const n of needles) {
      const hit = { c: await countContaining(surveyDb(), t, col.name, n) };
      expect(hit.c, `${t}.${col.name} holds ${n.slice(0, 8)}`).toBe(0);
    }
    // and the identity side holds no answer: only the has_responded row (day-granular) and the encrypted retry-window row
    expect(await identityDb().get("SELECT ts FROM has_responded WHERE person_id = ?", [who.id])).toEqual({ ts: "2026-06-01" });
    expect(JSON.stringify(await identityDb().all("SELECT * FROM cred_idem"))).not.toContain(c.redeem!.token);
  }, 60_000);

  it("@E2E-39 the spent-token table holds only a hash of prefix||token, never the token", async () => {
    const s = mkSurvey(); useSurveys(s);
    const c = await getCredential(base, await mkPerson(), s.id);
    await call(base, "POST", `/${s.id}/respond`, { body: { ...c.redeem, answers: GOOD_ANSWERS, strata: GOOD_STRATA } });
    const row = await surveyDb().get("SELECT * FROM spent_token") as { survey_id: string; token_hash: string };
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.token_hash).not.toContain(Buffer.from(c.redeem!.token, "base64url").toString("hex"));
  }, 60_000);

  it("@E2E-39 the assisted table can only hold channel=assisted, platform_linkable=1", async () => {
    const ins = async (channel: string, link: number) => await surveyDb().run("INSERT INTO survey_response_assisted (id, survey_id, answers, age_band, gender, tier, quality, mandal, channel, platform_linkable) VALUES (?,?,?,?,?,?,?,?,?,?)", [crypto.randomUUID(), "s", "{}", "NA", "NS", "T1", "normal", "NA", channel, link]);
    await expect(ins("app", 1)).rejects.toThrow();
    await expect(ins("assisted", 0)).rejects.toThrow();
    await expect(ins("assisted", 1)).resolves.not.toThrow();
  });
});

describe("shuffled batch writer", () => {
  it("@E2E-39 a flushed batch is a random permutation of arrival order, with fresh random ids that carry no order", async () => {
    const order: string[] = [];
    setBatching({ flushMs: 3_600_000, flushItems: 1000, onFlush: (b) => order.push(...b.map((x) => x.id)) });
    for (let i = 0; i < 40; i++) await enqueueResponseAsync(rec(i));
    expect(await pendingResponses()).toBe(40);
    expect(await flushResponsesAsync()).toBe(40);
    expect(await pendingResponses()).toBe(0);
    const byId = new Map((await surveyDb().all("SELECT id, answers FROM survey_response") as { id: string; answers: string }[]).map((r) => [r.id, (JSON.parse(r.answers) as { n: number }).n]));
    const arrival = order.map((id) => byId.get(id)!);
    expect([...arrival].sort((a, b) => a - b)).toEqual([...Array(40).keys()]); // nothing lost, nothing duplicated
    expect(arrival).not.toEqual([...Array(40).keys()]); // not in arrival order (probability of a false failure 1/40!)
    expect(new Set(order).size).toBe(40);
    for (const id of order) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // the stored order is by uuid, which says nothing about arrival
    const stored = (await surveyDb().all("SELECT id FROM survey_response") as { id: string }[]).map((r) => byId.get(r.id)!);
    expect(stored).not.toEqual([...Array(40).keys()]);
  });

  it("@E2E-39 the writer writes in the order its shuffle returns (a reversing shuffle reverses the write order)", async () => {
    const order: string[] = [];
    setBatching({ flushMs: 3_600_000, flushItems: 1000, shuffle: (arr) => [...arr].sort((x: any, y: any) => y.answers.n - x.answers.n), onFlush: (bt) => order.push(...bt.map((x) => x.id)) });
    for (let i = 0; i < 5; i++) await enqueueResponseAsync(rec(i));
    expect(await flushResponsesAsync()).toBe(5);
    const byId = new Map((await surveyDb().all("SELECT id, answers FROM survey_response") as { id: string; answers: string }[]).map((r) => [r.id, (JSON.parse(r.answers) as { n: number }).n]));
    expect(order.map((id) => byId.get(id))).toEqual([4, 3, 2, 1, 0]);
  });

  it("@E2E-39 flushes when flushItems are waiting, and on the jittered timer otherwise", async () => {
    setBatching({ flushMs: 3_600_000, flushItems: 3 });
    await enqueueResponseAsync(rec(1)); await enqueueResponseAsync(rec(2));
    expect(await pendingResponses()).toBe(2);
    await enqueueResponseAsync(rec(3));
    expect(await pendingResponses()).toBe(0);
    expect(await responseCounts("s1")).toEqual({ app: 3, assisted: 0 });
    setBatching({ flushMs: 20, flushItems: 1000, random: () => 0 });
    await enqueueResponseAsync(rec(4));
    expect(await pendingResponses()).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    expect(await pendingResponses()).toBe(0);
    expect((await responseCounts("s1")).app).toBe(4);
  });

  it("@E2E-39 a crash between enqueue and flush loses nothing: the encrypted journal is recovered", async () => {
    await enqueueResponseAsync(rec(1)); await enqueueResponseAsync({ ...rec(2), kind: "assisted" });
    const raw = await surveyDb().all("SELECT payload_enc FROM response_journal") as { payload_enc: string }[];
    expect(raw).toHaveLength(2);
    for (const r of raw) { expect(r.payload_enc).toMatch(/^v1\./); expect(r.payload_enc).not.toContain("answers"); }
    stopResponseTimer(); // "crash": the in-memory timer and counters are gone, the journal is on disk
    expect(await responseCounts("s1")).toEqual({ app: 0, assisted: 0 });
    expect(await flushResponsesAsync()).toBe(2);
    expect(await responseCounts("s1")).toEqual({ app: 1, assisted: 1 });
    expect(await flushResponsesAsync()).toBe(0);
    await expect(afterEnqueueAsync()).resolves.toBeUndefined();
  });

  it("@E2E-39 a failed flush leaves the journal intact for the next attempt", async () => {
    await enqueueResponseAsync(rec(1));
    await surveyDb().exec("ALTER TABLE survey_response RENAME TO survey_response_x");
    await expect(flushResponsesAsync()).rejects.toThrow();
    expect(await pendingResponses()).toBe(1);
    await surveyDb().exec("ALTER TABLE survey_response_x RENAME TO survey_response");
    expect(await flushResponsesAsync()).toBe(1);
  });
});

describe("answer validation", () => {
  it("@E2E-39 accepts a prefer-not option on a scale question and normalises multi-select order", () => {
    const s = mkSurvey({ questions: [{ id: "q", kind: "scale5", max_select: null, options: ["pn"] }, { id: "m", kind: "multi", max_select: null, options: ["a", "b", "c"] }] });
    expect(validateAnswers(s, { q: "pn", m: ["c", "a"] })).toEqual({ q: "pn", m: ["a", "c"] });
    expect(() => validateAnswers(s, { q: "nope", m: ["a"] })).toThrow(ResponseInvalid);
    expect(() => validateAnswers(s, { q: 3, m: ["zz"] })).toThrow(ResponseInvalid);
  });
});
