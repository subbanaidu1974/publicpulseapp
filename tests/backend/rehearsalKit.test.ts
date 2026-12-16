import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderReport, reportFileName, rehearse, type RehearsalResult } from "../../server/data/rehearsal";
import { main, seedSynthetic } from "../../scripts/cutover";

/**
 * The rehearsal kit of the cutover (S-256): one command, one report. The invented data set here is small; the large run that measures the
 * read-only window is made by hand with `npm run cutover -- rehearse --synthetic <rows>` and its report is headed SYNTHETIC.
 */
const MYSQL_URL = process.env.MYSQL_TEST_URL;

const sample: RehearsalResult = {
  synthetic: true, source: "invented, 10 issue rows", at: "2026-12-15T10:00:00.000Z", windowMs: 1500, totalRows: 10, sqliteUntouched: true, ok: true,
  steps: [{ step: "prepare", exit: 0, ms: 120 }, { step: "run", exit: 0, ms: 900 }],
  tables: [{ store: "issues", table: "issue", source_rows: 10, target_rows: 10, source_checksum: "ab".repeat(16), target_checksum: "ab".repeat(16), same: true }],
};

describe("rehearsal report format @E2E-506", () => {
  it("has the SYNTHETIC heading and file name, counts, checksums, timings and an empty signature line", () => {
    const md = renderReport(sample);
    expect(md.split("\n")[0]).toMatch(/^# SYNTHETIC /);
    expect(reportFileName(sample)).toMatch(/-SYNTHETIC-/);
    expect(md).toContain("| issues | issue | 10 | 10 | " + "ab".repeat(16));
    expect(md).toMatch(/\| run \| 0 \| 0\.90 s/);
    expect(md).toMatch(/Read-only window.*1\.50 s/);
    expect(md).toMatch(/\n## Signature\n\nData owner \(name\): \n\nSignature: \n\nDate: \n/); // nothing filled in
    const real = renderReport({ ...sample, synthetic: false });
    expect(real.split("\n")[0]).not.toMatch(/SYNTHETIC/);
    expect(reportFileName({ ...sample, synthetic: false })).not.toMatch(/SYNTHETIC/);
  });
  it("refuses a MySQL server that is not on this machine, and a call with no data or two", async () => {
    const noop = async () => 0;
    const base = { run: noop, open: () => ({ plans: [], close: async () => undefined }) };
    await expect(rehearse({ ...base, mysqlUrl: "mysql://u:p@db.example.com:3306/x", synthetic: 5 })).rejects.toThrow(/on this machine/);
    await expect(rehearse({ ...base, mysqlUrl: "mysql://u:p@127.0.0.1:3306/x" })).rejects.toThrow(/either --from/);
    await expect(rehearse({ ...base, mysqlUrl: "mysql://u:p@127.0.0.1:3306/x", synthetic: 5, from: "." })).rejects.toThrow(/either --from/);
  });
});

describe.skipIf(!MYSQL_URL)("rehearsal kit on a copy of invented data against MySQL 8.4 @E2E-506", { timeout: 300_000 }, () => {
  it("runs prepare, plan, window, run, verify and back on a copy, leaves the original alone and writes the report", async () => {
    const orig = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rehearsal-src-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rehearsal-out-"));
    try {
      await seedSynthetic(orig, 300);
      const before = fs.readdirSync(orig).map((f) => f + ":" + fs.statSync(path.join(orig, f)).size).join();
      const lines: string[] = [];
      const code = await main(["rehearse", "--from", orig, "--mysql-url", MYSQL_URL!, "--out", out], process.env, (s) => lines.push(s));
      expect(lines.join("\n")).toMatch(/rehearsal clean/);
      expect(code).toBe(0);
      expect(fs.readdirSync(orig).map((f) => f + ":" + fs.statSync(path.join(orig, f)).size).join()).toBe(before);
      const files = fs.readdirSync(out);
      const md = fs.readFileSync(path.join(out, files.find((f) => f.endsWith(".md"))!), "utf8");
      expect(md.split("\n")[0]).toMatch(/^# Cutover rehearsal report \(copy/); // a copy of a folder is not labelled invented by the kit: the caller knows
      expect(md).toMatch(/\| identity \| persons \| 30 \| 30 \|/);
      expect(md).toMatch(/\| issues \| issue \| 300 \| 300 \|/);
      for (const step of ["prepare", "plan", "window on", "run", "verify", "back"]) expect(md).toContain("| " + step);
      expect(md).not.toMatch(/\| NO \|/);
      expect(md).toMatch(/Signature: \n/);
      // the working databases are gone
      const { MysqlDb, parseMysqlUrl } = await import("../../server/data");
      const admin = new MysqlDb({ ...parseMysqlUrl(MYSQL_URL!), database: "information_schema", poolSize: 1 });
      try { expect(await admin.all("SELECT schema_name FROM schemata WHERE schema_name LIKE 'rehearsal\\_%'")).toEqual([]); } finally { await admin.close(); }
    } finally { fs.rmSync(orig, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
  });
  it("a synthetic run is headed SYNTHETIC in its heading and file name", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rehearsal-out-"));
    try {
      const code = await main(["rehearse", "--synthetic", "200", "--mysql-url", MYSQL_URL!, "--out", out], process.env, () => undefined);
      expect(code).toBe(0);
      const md = fs.readdirSync(out).find((f) => f.endsWith(".md"))!;
      expect(md).toMatch(/SYNTHETIC/);
      expect(fs.readFileSync(path.join(out, md), "utf8").split("\n")[0]).toMatch(/^# SYNTHETIC /);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
  });
});
