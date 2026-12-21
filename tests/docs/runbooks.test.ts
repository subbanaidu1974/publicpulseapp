import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const rd = (p: string) => fs.readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
const RUNBOOKS = ["docs/RUNBOOK.md", "docs/BREACH_RUNBOOK.md", "docs/ASSISTED_RUNBOOK.md"];
const STATUS = /^Rehearsal status: (not rehearsed|run locally on (\d{4}-\d{2}-\d{2}) at ([0-9a-f]{7,12})|run on the real server on (\d{4}-\d{2}-\d{2}) \(recorded in docs\/BACKUP_SQLITE\.md\))/;

describe("runbooks walked (S-276)", () => {
  it("@E2E-614 every section and every command block of the runbooks carries a rehearsal status: not rehearsed, run locally on a date at a real commit, or run on the real server on a date recorded in BACKUP_SQLITE.md", () => {
    for (const f of RUNBOOKS) {
      const lines = rd(f).split("\n");
      let infence = false, sec = "", secHas = true, afterFence = false;
      const flush = () => expect(secHas, `${f}: section "${sec}" has no "Rehearsal status:" line`).toBe(true);
      let blocks = 0;
      lines.forEach((l, i) => {
        if (l.startsWith("```")) {
          if (!infence) infence = true;
          else {
            infence = false; blocks++;
            const next = lines.slice(i + 1).find((x) => x.trim() !== "");
            expect(next, `${f} line ${i + 1}: command block without a status line after it`).toMatch(STATUS);
          }
          return;
        }
        if (infence) return;
        if (/^## /.test(l)) { flush(); sec = l; secHas = false; }
        const m = STATUS.exec(l);
        if (m) {
          secHas = true;
          if (m[4]) {
            // a real-server claim must cite a dated record that really exists in BACKUP_SQLITE.md
            const rec = rd("docs/BACKUP_SQLITE.md").split("\n").filter((x) => x.includes(m[4]) && /real server/i.test(x));
            expect(rec.length, `${f}: cited real-server date ${m[4]} has no record in docs/BACKUP_SQLITE.md`).toBeGreaterThan(0);
          }
          if (m[3]) {
            expect(m[2], f).toBe("2026-12-15");
            expect(() => execFileSync("git", ["cat-file", "-e", `${m[3]}^{commit}`], { cwd: root, stdio: "ignore" }), `${f}: ${m[3]} is not a commit`).not.toThrow();
          }
        } else if (/^Rehearsal status:/.test(l)) expect.fail(`${f}: unrecognised status wording: ${l}`);
      });
      flush();
      if (f === "docs/RUNBOOK.md") expect(blocks).toBe(8);
    }
    // a "run locally" claim must not sit on a command that needs a server, containers or MySQL tools
    const rb = rd("docs/RUNBOOK.md");
    expect(rb).not.toMatch(/run locally on[^\n]*(backup:mysql|rotate-password|pitr\.sh)/);
  });

  it("@E2E-615 the on-call name comes from one place and is still a placeholder", () => {
    const o = JSON.parse(rd("docs/ONCALL.json"));
    expect(o.name).toMatch(/^PLACEHOLDER-/);
    expect(o.contact).toMatch(/^PLACEHOLDER-/);
    expect(String(o.status)).toMatch(/PLACEHOLDER/);
    for (const f of ["docs/RUNBOOK.md", "docs/BREACH_RUNBOOK.md"]) expect(rd(f), f).toContain("docs/ONCALL.json");
    for (const f of RUNBOOKS) {
      const t = rd(f);
      expect(t, `${f} repeats a phone number`).not.toMatch(/\+91\s?\d{10}|\b\d{10}\b/);
      expect(t, `${f} names an on-call person`).not.toMatch(/on-call[^.\n]{0,40}(is|:)\s+[A-Z][a-z]+ [A-Z][a-z]+/);
    }
  });
});
