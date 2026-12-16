import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const rd = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const touching = (file: string): string[] => execFileSync("git", ["log", "--format=%h", "--", file], { cwd: root }).toString().split(/\s+/).filter(Boolean);

/** Table rows of the form | ... `path` ... | ... | `hash` | : the path is in a backtick cell, hashes are the hex backtick cells of the row, paired with the files in order. */
function listed(md: string): { file: string; hash: string }[] {
  const out: { file: string; hash: string }[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const ticks = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const files = ticks.filter((t) => /^(server|src|scripts)\/[\w./-]+\.tsx?$/.test(t));
    const hashes = ticks.filter((t) => /^[0-9a-f]{7,12}$/.test(t));
    if (files.length && hashes.length) files.forEach((file, i) => out.push({ file, hash: hashes[Math.min(i, hashes.length - 1)] }));
  }
  return out;
}

describe("review pack and red-team scope (S-181)", () => {
  it("@E2E-610 the review pack and the red-team scope list their files, each with a commit that really changed that file", () => {
    for (const doc of ["docs/gate/evidence/crypto-review-pack.md", "docs/RED_TEAM_SCOPE.md"]) {
      const text = rd(doc);
      expect(text, doc).toMatch(/refreshed against commit `[0-9a-f]{7,12}`/i);
      const rows = listed(text);
      expect(rows.length, doc).toBeGreaterThanOrEqual(doc.includes("crypto") ? 15 : 8);
      for (const r of rows) {
        expect(fs.existsSync(path.join(root, r.file)), `${doc}: ${r.file} does not exist`).toBe(true);
        expect(touching(r.file), `${doc}: ${r.hash} is not a commit that changed ${r.file}`).toContain(r.hash.slice(0, 7));
      }
    }
    const pack = rd("docs/gate/evidence/crypto-review-pack.md");
    for (const must of ["server/civic/surveys/blind.ts", "src/lib/blind.ts", "server/civic/providers/stsCredentials.ts", "server/civic/providers/mailbrevo.ts", "server/data/tlsPolicy.ts", "server/data/secrets.ts", "server/civic/issues/media.ts"]) expect(pack).toContain(must);
    expect(pack).toMatch(/not a review and approves nothing/);
  });

  it("@E2E-611 the self-assessment is headed INTERNAL, NOT INDEPENDENT and is not filed as gate row 2 evidence", () => {
    const sa = rd("docs/gate/evidence/internal-redteam-self-assessment.md");
    expect(sa.split(/\r?\n/)[0]).toMatch(/^# INTERNAL, NOT INDEPENDENT/);
    expect(sa).toMatch(/not evidence for release gate row 2/i);
    const row2 = path.join(root, "docs/gate/02");
    for (const f of fs.existsSync(row2) ? fs.readdirSync(row2, { recursive: true }).map(String) : []) {
      if (/\.(md|json|txt)$/.test(f)) expect(rd(`docs/gate/02/${f}`)).not.toContain("internal-redteam-self-assessment");
    }
  });
});
