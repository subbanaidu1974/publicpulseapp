/**
 * Read performance of the issues store (S-268): finds the public and queue reads that scan a table, with and without the candidate indexes.
 *
 *   npx tsx scripts/read-perf.ts [rows]          default 200000 issues; CIVIC_DB is forced to :memory:
 *
 * What it does, in this order:
 *  1. Fills an in-memory issues store (the real migrations, SQLite) with INVENTED rows: about three events, one appeal in twenty, and one
 *     rebuttal in fifty per issue, a few thousand villages. Nothing here is election or person data.
 *  2. Runs every hot read through `observeDb` (server/data/observe.ts, the slow query log of S-267) with a low threshold, so what it prints as
 *     "slow" is what the log would show: statement text with literals masked.
 *  3. Prints, per read, the SQLite query plan and the median of several runs.
 *  4. Creates the candidate indexes (server/civic/issues/readIndexes.ts) and prints the same again.
 *
 * It measures SQLite on this machine only. Numbers from a laptop are evidence for "this scans a table", not for production latency: MySQL
 * 8.4 plans differ, and no MySQL numbers are produced here (docs/backend/READ_PERFORMANCE.md says so).
 */
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";

process.env.CIVIC_DB = ":memory:";
process.env.CIVIC_SLOW_QUERY_MS ??= "0";

const rows = Math.max(1000, Number(process.argv[2]) || 200_000);

async function main(): Promise<void> {
  const { resetDbForTests, migrate } = await import("../server/civic/core");
  const { issuesDb } = await import("../server/civic/core/asyncBridge");
  const { IssueReads, publicListSql } = await import("../server/data/repos/issueReads");
  const { observeDb } = await import("../server/data/observe");
  const { READ_INDEXES } = await import("../server/civic/issues/readIndexes");
  await import("../server/civic/issues/service"); // registers the issues migrations
  resetDbForTests(); migrate();
  const raw = issuesDb();

  /* ---- invented volume ---- */
  const villages = Array.from({ length: 4000 }, (_, i) => "V-" + String(i).padStart(5, "0"));
  const cats = ["roads", "water", "power", "sanitation", "health", "schools", "transport", "welfare", "other"];
  const t0 = Date.UTC(2026, 0, 1);
  const iso = (n: number) => new Date(t0 + n * 60_000).toISOString();
  const id = (n: number, k: string) => crypto.createHash("sha1").update(k + n).digest("hex").slice(0, 32);
  const started = performance.now();
  const chunk = 5000;
  for (let from = 0; from < rows; from += chunk) {
    await raw.tx(async (tx) => {
      for (let n = from; n < Math.min(rows, from + chunk); n++) {
        const issue = id(n, "i");
        const moderation = n % 100 === 0 ? "held" : n % 333 === 0 ? "taken_down" : "ok";
        const status = ["Reported", "Verified", "Assigned", "InProgress", "Resolved", "Reopened"][n % 6];
        await tx.run(`INSERT INTO issue (id, category, desc_en, village_lgd, department, status, moderation, reporter_id, created_at, updated_at, sla_due, esc_level, channel, mod_escalated)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,0)`, [issue, cats[n % cats.length], "invented report " + n, villages[(n * 7) % villages.length], "Dept " + (n % 12), status, moderation, "pseud-" + (n % 50_000), iso(n), iso(n), iso(n + 60 * 24 * 3), n % 40 === 0 ? "assisted" : "app"]);
        for (let e = 0; e < 3; e++) await tx.run("INSERT INTO issue_event (issue_id, type, status, village_lgd, category, department, at) VALUES (?,?,?,?,?,?,?)", [issue, e === 0 ? "reported" : "status", status, villages[(n * 7) % villages.length], cats[n % cats.length], "Dept " + (n % 12), iso(n + e)]);
        if (n % 20 === 0) await tx.run("INSERT INTO issue_appeal (id, issue_id, person_id, reason, status, at) VALUES (?,?,?,?,?,?)", [id(n, "a"), issue, "pseud-" + n, "invented", n % 40 === 0 ? "pending" : "decided", iso(n + 5)]);
        if (n % 50 === 0) await tx.run("INSERT INTO officer_rebuttal (id, issue_id, officer_tag, text, at) VALUES (?,?,?,?,?)", [id(n, "r"), issue, "officer-" + (n % 300), "invented answer", iso(n + 9)]);
      }
    });
  }
  console.log(`filled ${rows} issues in ${Math.round(performance.now() - started)} ms (SQLite in memory, invented rows)\n`);

  /* ---- the reads, through the slow query log wrapper ---- */
  const slow: string[] = [];
  const db = observeDb(raw, { store: "issues", slowMs: 5, onSlow: (q) => slow.push(`${q.ms} ms  ${q.sql}`) });
  const reads = new IssueReads(db);
  const mid = id(Math.floor(rows / 2), "i");
  const lastCreated = iso(rows - 30), midVillage = villages[(Math.floor(rows / 2) * 7) % villages.length];
  const list = publicListSql([], [], null), listVillage = publicListSql(["i.village_lgd = ?"], [midVillage], null), listAfter = publicListSql([], [], { created: iso(Math.floor(rows / 2)), id: "ffffffff" });
  const OPEN = "('Reported','Verified','Assigned','InProgress','Reopened')";
  interface Q { name: string; sql: string; params: (string | number)[]; run: () => Promise<unknown> }
  const qs: Q[] = [
    { name: "public list, newest first", sql: list.sql, params: list.params, run: () => reads.publicList([], [], null) },
    { name: "public list, one village", sql: listVillage.sql, params: listVillage.params, run: () => reads.publicList(["i.village_lgd = ?"], [midVillage], null) },
    { name: "public list, a later page", sql: listAfter.sql, params: listAfter.params, run: () => reads.publicList([], [], { created: iso(Math.floor(rows / 2)), id: "ffffffff" }) },
    { name: "issue timeline (detail page)", sql: "SELECT type, status, at FROM issue_event WHERE issue_id = ? ORDER BY seq", params: [mid], run: () => reads.timeline(mid) },
    { name: "officer rebuttals of one issue", sql: "SELECT officer_tag, text, at FROM officer_rebuttal WHERE issue_id = ? ORDER BY at, id", params: [mid], run: () => reads.rebuttalsOf(mid) },
    { name: "appeals of one issue", sql: "SELECT status, at, decided_at FROM issue_appeal WHERE issue_id = ? ORDER BY at DESC, CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC", params: [mid], run: () => reads.appealsOf(mid) },
    { name: "moderation queue (held)", sql: "held page", params: [], run: () => reads.heldPage("held", null, 50) },
    { name: "open queue by due date", sql: `SELECT * FROM issue WHERE moderation = 'ok' AND status IN ${OPEN} ORDER BY sla_due, id LIMIT 50 OFFSET 0`, params: [], run: () => reads.openQueue(0, 50) },
    { name: "public feed after the newest events", sql: "SELECT e.seq FROM issue_event e JOIN issue i ON i.id = e.issue_id WHERE e.seq > ? AND i.channel <> 'assisted' AND (i.moderation = 'ok' OR e.type = 'taken_down') ORDER BY e.seq LIMIT 200", params: [rows * 3 - 100], run: () => reads.feed(rows * 3 - 100, 200) },
  ];
  void lastCreated;

  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  async function pass(label: string): Promise<Map<string, number>> {
    console.log(`=== ${label} ===`);
    const out = new Map<string, number>();
    for (const q of qs) {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) { const t = performance.now(); await q.run(); times.push(performance.now() - t); }
      const m = median(times);
      out.set(q.name, m);
      const plan = q.sql.startsWith("held page") ? [] : (await raw.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q.sql, q.params)).map((r) => r.detail);
      console.log(`${q.name.padEnd(38)} ${m.toFixed(2).padStart(9)} ms   ${plan.join(" | ") || "(plan not shown: several statements)"}`);
    }
    return out;
  }
  // The migration already made the indexes: take them away so "before" is the store as it was.
  for (const s of READ_INDEXES) await raw.exec(`DROP INDEX IF EXISTS ${/INDEX IF NOT EXISTS (\w+) ON/.exec(s)![1]}`);
  const before = await pass("before: no candidate index");
  console.log("\nslow query log at 5 ms (statement text, literals masked):");
  for (const s of [...new Set(slow.map((x) => x.replace(/^\d+ ms {2}/, "")))].slice(0, 12)) console.log("  " + s.slice(0, 160) + (s.length > 160 ? " ..." : ""));
  slow.length = 0;

  for (const sql of READ_INDEXES) await raw.exec(sql);
  const fresh = await pass("after: candidate indexes created, statistics not refreshed");
  await raw.exec("ANALYZE");
  const after = await pass("after: candidate indexes created and ANALYZE run");
  console.log("\nbefore -> after -> after ANALYZE (median of 7 runs, ms):");
  for (const q of qs) console.log(`  ${q.name.padEnd(38)} ${before.get(q.name)!.toFixed(2).padStart(9)} -> ${fresh.get(q.name)!.toFixed(2).padStart(9)} -> ${after.get(q.name)!.toFixed(2).padStart(9)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
