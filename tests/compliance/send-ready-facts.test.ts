/** The send-ready packages must keep up with what is running (S-170, S-175, S-177). When a fact below changes, change the documents and this test together. */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { missingReport } from "../../scripts/audio-missing";

const root = process.cwd();
const rd = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const files = (dir: string): string[] => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
const PACKAGES = ["docs/compliance/counsel-package", "docs/decisions/affidavit-consent-package", "docs/decisions/officer-onboarding-package"];
const SENT_TO_OTHERS = [...PACKAGES.flatMap(files), "docs/compliance/COUNSEL_ENGAGEMENT_BRIEF.md", "docs/compliance/COUNSEL_PACK.md", "docs/gate/evidence/crypto-review-pack.md", "docs/RED_TEAM_SCOPE.md"];

describe("send-ready packages match the running facts", () => {
  it("none still says the mail vendor was never used, or that no vendor of any kind exists", () => {
    for (const f of SENT_TO_OTHERS) expect(rd(f), f).not.toMatch(/never run against the real service|no vendor is contracted|no real vendor is contracted|No real vendor yet|no real AWS account, mail vendor/i);
  });

  it("the question pack tells counsel about the preview server, what the notices leave out and the off-server copies", () => {
    for (const f of ["docs/compliance/COUNSEL_PACK.md", "docs/compliance/counsel-package/attachments/COUNSEL_PACK.md"]) {
      const t = rd(f);
      for (const q of ["| H9 |", "| H10 |", "| H11 |"]) expect(t, f).toContain(q);
      expect(t).toMatch(/public preview server/i);
      expect(t).toMatch(/owner's own computer/);
    }
    expect(rd("docs/compliance/counsel-package/00-COVER-EMAIL.md")).toMatch(/public preview/i);
  });

  it("no package carries a real mailbox: only placeholders and published authority addresses", () => {
    for (const f of SENT_TO_OTHERS) {
      const found = rd(f).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
      expect(found.filter((a) => !/\.invalid$|@example\.|@cert-in\.org\.in$/i.test(a)), f).toEqual([]);
    }
  });

  it("the audio brief states the number of files the recording report counts", () => {
    const r = missingReport(root);
    const prompts = new Set(missingReport(root).text.split("\n").slice(1).map((l) => l.split(":")[0])).size;
    const brief = rd("docs/decisions/S-151-audio-brief.md");
    expect(brief).toContain(`${prompts} recordable prompts`);
    expect(brief).toContain(`${r.total} files`);
  });
});
