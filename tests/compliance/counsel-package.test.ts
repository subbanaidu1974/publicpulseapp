import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const rd = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const A = "docs/compliance/counsel-package/attachments/";

/** Attachment -> the source file it is a copy of. The design extract is an extract by hand and is not in this list. */
export const ATTACHMENT_SOURCES: Record<string, string> = {
  "COUNSEL_PACK.md": "docs/compliance/COUNSEL_PACK.md",
  "ARTEFACT_TEXT.md": "docs/compliance/ARTEFACT_TEXT.md",
  "artefacts.json": "docs/compliance/artefacts.json",
  "GRIEVANCE_OFFICER_ROLE.md": "docs/compliance/GRIEVANCE_OFFICER_ROLE.md",
  "INCIDENT_AND_VDP.md": "docs/compliance/INCIDENT_AND_VDP.md",
  "RETENTION.md": "docs/RETENTION.md",
  "BREACH_RUNBOOK.md": "docs/BREACH_RUNBOOK.md",
  "THREAT_MODEL.md": "docs/THREAT_MODEL.md",
};

describe("UT-counsel-package (S-170)", () => {
  it("@E2E-606 every attachment equals its source file", () => {
    for (const [a, src] of Object.entries(ATTACHMENT_SOURCES)) {
      expect(rd(A + a).replace(/\r\n/g, "\n"), `${A}${a} differs from ${src}: copy the source over it`).toBe(rd(src).replace(/\r\n/g, "\n"));
    }
    // every attachment file is either mapped here or the hand-made design extract
    const files = fs.readdirSync(path.join(root, A)).filter((f) => f !== "DESIGN_2028_sections_3.1_3.8-3.10.md");
    expect(files.sort()).toEqual(Object.keys(ATTACHMENT_SOURCES).sort());
  });

  it("@E2E-607 the questions opened in waves 5 to 8 are present", () => {
    for (const f of ["docs/compliance/COUNSEL_PACK.md", A + "COUNSEL_PACK.md"]) {
      const t = rd(f);
      expect(t).toMatch(/\| H1 \|[^\n]*(media|audio)[^\n]*retention/i);
      expect(t).toMatch(/\| H2 \|[^\n]*personal files are held/i);
      expect(t).toMatch(/\| H3 \|[^\n]*news-report facts/i);
      expect(t).toMatch(/\| H4 \|[^\n]*backups that still hold erased files/i);
      expect(t).toMatch(/\| H5 \|[^\n]*[Ee]mail accounts/);
      expect(t).toMatch(/\| H6 \|[^\n]*[Mm]ail vendor as a processor/);
      expect(t).toMatch(/\| H7 \|[^\n]*video switch/);
    }
  });

  it("@E2E-608 the package still says DRAFT and not sent, and nothing in it claims approval", () => {
    const att = rd("docs/compliance/counsel-package/01-ATTACHMENTS.md");
    expect(att).toMatch(/DRAFT\. NOT SENT/);
    expect(att).toMatch(/commit `[0-9a-f]{7,40}`/); // names the commit it was refreshed against (filled when committed)
    expect(att).not.toMatch(/\{COMMIT\}/);
    const memo = rd("docs/compliance/counsel-package/02-WHEN-THE-MEMO-ARRIVES.md");
    expect(memo).toMatch(/DRAFT, NOT SENT/);
    expect(memo).toMatch(/0 of 18|stays 0 of 18/);
    for (const f of fs.readdirSync(path.join(root, "docs/compliance/counsel-package")).filter((x) => x.endsWith(".md"))) {
      const t = rd("docs/compliance/counsel-package/" + f);
      expect(t, f).not.toMatch(/counsel (has )?(approved|signed off|confirmed)\b/i);
      expect(t, f).not.toMatch(/status:\s*\**\s*(approved|final|signed off)\b/i);
    }
  });
});
