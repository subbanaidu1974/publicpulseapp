/**
 * S-277 exit checklist, B1 "No statement joins across schemas", for the MySQL-era repositories.
 *
 * tests/civic/stores.test.ts (@E2E-89) already scans server/civic and server/people-api.ts for ATTACH and for one SQL literal naming tables of two
 * stores, using STORE_TABLES. This file applies the same rule to server/data/repos (the repositories that run on SQLite and MySQL) and to the
 * generated MySQL baselines. It does not edit or duplicate the E2E-89 test; it reuses its allow-lists (STORE_TABLES) as the placement source.
 *
 * Limits (be honest): a statement is one string literal. SQL assembled from several literals, or a table name held in a variable, is not seen.
 * Tables that belong to no store listed in STORE_TABLES or in a *.mysql.sql baseline (media hub and video tables, idempotency) are not placed here.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { STORE_NAMES, STORE_TABLES, type StoreName } from "../../server/civic/core/stores";

const ROOT = process.cwd();
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
const tablesInBaseline = (file: string): string[] => [...fs.readFileSync(file, "utf8").matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+`([a-z_0-9]+)`/gi)].map((m) => m[1].toLowerCase());

/** table -> store, from the civic allow-lists and from the generated MySQL baselines (which must agree). */
function ownerMap(): { owner: Map<string, StoreName>; conflicts: string[] } {
  const owner = new Map<string, StoreName>(), conflicts: string[] = [];
  const put = (t: string, s: StoreName, from: string) => {
    if (t === "migrations") return;
    const prev = owner.get(t);
    if (prev && prev !== s) conflicts.push(`${t}: ${prev} vs ${s} (${from})`);
    owner.set(t, s);
  };
  for (const s of STORE_NAMES) for (const t of STORE_TABLES[s]) put(t, s, "STORE_TABLES");
  for (const s of ["identity", "issues", "survey"] as const) for (const t of tablesInBaseline(path.join(ROOT, "server/data/schema", `${s}.mysql.sql`))) put(t, s, `${s}.mysql.sql`);
  for (const t of ["audit_log", "audit_anchors", "audit_head"]) put(t, "audit", "audit schema");
  return { owner, conflicts };
}

/** Stores named by the FROM / JOIN / INTO / UPDATE / TABLE targets of every SQL string literal in the source; only literals naming 2+ stores are returned. */
function crossStoreStatements(src: string, owner: Map<string, StoreName>): { stores: StoreName[]; text: string }[] {
  const out: { stores: StoreName[]; text: string }[] = [];
  for (const lit of stripComments(src).match(/`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"/g) ?? []) {
    if (!/\b(SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE)\b/i.test(lit)) continue;
    const stores = new Set<StoreName>();
    for (const m of lit.replace(/--[^\n]*/g, "").matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+[`"]?([a-z_][a-z0-9_]*)/gi)) { const s = owner.get(m[1].toLowerCase()); if (s) stores.add(s); }
    if (stores.size > 1) out.push({ stores: [...stores], text: lit.replace(/\s+/g, " ").slice(0, 100) });
  }
  return out;
}

describe("no statement joins across stores (S-277 B1)", () => {
  const { owner, conflicts } = ownerMap();

  it("the allow-lists and the MySQL baselines place every table in one store only", () => {
    expect(conflicts).toEqual([]);
    expect(owner.size).toBeGreaterThan(100);
    expect(owner.get("persons")).toBe("identity");
    expect(owner.get("issue")).toBe("issues");
    expect(owner.get("survey_response")).toBe("survey");
    expect(owner.get("audit_log")).toBe("audit");
  });

  it("no foreign key in a MySQL baseline points at a table of another store", () => {
    const bad: string[] = [];
    for (const s of ["identity", "issues", "survey"] as const) {
      const sql = fs.readFileSync(path.join(ROOT, "server/data/schema", `${s}.mysql.sql`), "utf8");
      for (const m of sql.matchAll(/REFERENCES\s+`([a-z_0-9]+)`/gi)) if (owner.get(m[1].toLowerCase()) !== s) bad.push(`${s}.mysql.sql references ${m[1]}`);
    }
    expect(bad).toEqual([]);
  });

  it("no SQL literal in server/data/repos or server/data/schema names tables of two stores", () => {
    const dirs = ["server/data/repos", "server/data/schema"].map((d) => path.join(ROOT, d));
    const files = dirs.flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith(".ts")).map((f) => path.join(d, f)));
    expect(files.length).toBeGreaterThan(30);
    const found = files.flatMap((f) => crossStoreStatements(fs.readFileSync(f, "utf8"), owner).map((c) => `${path.relative(ROOT, f)}: ${c.stores.join("+")}: ${c.text}`));
    expect(found).toEqual([]);
  });

  it("the detector does flag a statement that joins two stores (so a pass means something)", () => {
    const bad = 'db.all("SELECT i.id FROM issue i JOIN persons p ON p.id = i.reporter")';
    const good = 'db.all("SELECT i.id FROM issue i JOIN issue_me_too m ON m.issue_id = i.id")';
    expect(crossStoreStatements(bad, owner).map((c) => [...c.stores].sort())).toEqual([["identity", "issues"]]);
    expect(crossStoreStatements(good, owner)).toEqual([]);
    expect(crossStoreStatements('x("SELECT 1 FROM audit_log a JOIN survey_response r ON 1")', owner)).toHaveLength(1);
  });
});
