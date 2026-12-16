import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { grievanceContact, grievanceLine, strictContactProblem, withGrievanceContact } from "../../server/civic/households/notices/grievanceContact";
import { productionProblems } from "../../server/civic/guards";
import { getNotice } from "../../server/civic/households/routes";

const root = process.cwd();
const FAKE = { GRIEVANCE_OFFICER_NAME: "Test Person Only", GRIEVANCE_OFFICER_EMAIL: "test-contact@example.org", GRIEVANCE_OFFICER_ADDRESS: "1 Sample Road, Test Town" } as NodeJS.ProcessEnv;
const PLACEHOLDER = "grievance@example.invalid";

describe("UT-grievance-contact (S-305)", () => {
  it("@E2E-592 one setting reaches the contact and every notice that is served", () => {
    const c = grievanceContact(FAKE);
    expect(c).toMatchObject({ appointed: true, name: "Test Person Only", email: "test-contact@example.org", postalAddress: "1 Sample Road, Test Town" });
    expect(c.status).toMatch(/^DRAFT/);
    for (const purpose of ["signup", "household_invite", "minor_dependent"]) {
      const n = withGrievanceContact(getNotice(purpose)!, FAKE);
      expect(n.text.en).toContain("Test Person Only");
      expect(n.text.en).toContain("test-contact@example.org");
      expect(n.text.te).toContain("test-contact@example.org");
      expect(n.text.te).toMatch(/[ఀ-౿]/);
      // the stored, versioned wording is not changed by serving it
      expect(getNotice(purpose)!.text.en).not.toContain("test-contact@example.org");
    }
  });

  it("@E2E-593 with no contact the notices and contact say 'not yet appointed' in English and Telugu and show no address", () => {
    for (const env of [{} as NodeJS.ProcessEnv, { GRIEVANCE_OFFICER_NAME: "TO BE APPOINTED", GRIEVANCE_OFFICER_EMAIL: PLACEHOLDER } as NodeJS.ProcessEnv, { GRIEVANCE_OFFICER_NAME: "A Name" } as NodeJS.ProcessEnv]) {
      const c = grievanceContact(env);
      expect(c).toMatchObject({ appointed: false, name: null, email: null, postalAddress: null });
      const l = grievanceLine(c);
      expect(l.en).toMatch(/not yet appointed/);
      expect(l.te).toMatch(/ఇంకా నియమించలేదు/);
      const n = withGrievanceContact(getNotice("signup")!, env);
      expect(n.text.en).toMatch(/not yet appointed\.$/);
      expect(n.text.te).toMatch(/ఇంకా నియమించలేదు\.$/);
      expect(JSON.stringify([c, n])).not.toMatch(/example\.invalid|@/);
    }
  });

  it("@E2E-594 the strict switch refuses a production start with the placeholder, and is off by default", () => {
    expect(strictContactProblem({} as NodeJS.ProcessEnv)).toBeNull();
    expect(strictContactProblem({ GRIEVANCE_CONTACT_STRICT: "1" } as NodeJS.ProcessEnv)).toMatch(/placeholder/);
    expect(strictContactProblem({ ...FAKE, GRIEVANCE_CONTACT_STRICT: "1" } as NodeJS.ProcessEnv)).toBeNull();
    const keep = { ...process.env };
    try {
      process.env.GRIEVANCE_CONTACT_STRICT = "1";
      delete process.env.GRIEVANCE_OFFICER_NAME; delete process.env.GRIEVANCE_OFFICER_EMAIL;
      expect(productionProblems().some((p) => /GRIEVANCE_CONTACT_STRICT/.test(p))).toBe(true);
      Object.assign(process.env, FAKE);
      expect(productionProblems().some((p) => /GRIEVANCE_CONTACT_STRICT/.test(p))).toBe(false);
      delete process.env.GRIEVANCE_CONTACT_STRICT; delete process.env.GRIEVANCE_OFFICER_NAME; delete process.env.GRIEVANCE_OFFICER_EMAIL;
      expect(productionProblems().some((p) => /GRIEVANCE_CONTACT_STRICT/.test(p))).toBe(false);
    } finally {
      for (const k of ["GRIEVANCE_CONTACT_STRICT", "GRIEVANCE_OFFICER_NAME", "GRIEVANCE_OFFICER_EMAIL", "GRIEVANCE_OFFICER_ADDRESS"]) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; }
    }
  });
});

/**
 * Leftover scan. Every copy of the placeholder address under src/, server/, docs/ and data/ must be on this list, with the reason.
 * A string entry matches one file; an entry ending in "/" matches a folder.
 */
export const ALLOWED_PLACEHOLDER_COPIES: { path: string; reason: string }[] = [
  { path: "server/civic/households/notices/grievance_officer.json", reason: "the one source of the placeholder; the code treats it as 'not yet appointed' and never serves it" },
  { path: "docs/compliance/ARTEFACT_TEXT.md", reason: "generated listing of the source files for counsel (scripts/gen-compliance-text); follows the json source" },
  { path: "docs/compliance/COUNSEL_PACK.md", reason: "counsel pack table row A4 describes the placeholder as a placeholder" },
  { path: "docs/compliance/COUNSEL_ENGAGEMENT_BRIEF.md", reason: "step 4 tells the owner what to replace" },
  { path: "docs/compliance/counsel-package/", reason: "counsel package attachments are copies of the docs/compliance sources and follow them" },
  { path: "docs/THREAT_MODEL.md", reason: "threat T-38 names the placeholder officer address as an open risk; the counsel attachment copy follows it" },
  { path: "docs/gate/13/README.md", reason: "gate row 13 says the contact must not be the placeholder" },
  { path: "docs/RELEASE_GATE.md", reason: "gate row 13 wording names the placeholder as what must be replaced" },
  { path: "docs/ROADMAP.md", reason: "rule that placeholders never count as real contacts" },
  { path: "docs/STORY_TRACKER.md", reason: "generated from the tracker: story S-171 title" },
  { path: "docs/stories/", reason: "tracker data and its generated page: story S-171 and S-305 titles" },
  { path: "docs/roadmap/", reason: "wave plans and assignments that describe this story" },
  { path: "docs/decisions/", reason: "decision records that name the placeholder" },
];

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(ts|tsx|js|json|md|html|txt|csv|ya?ml|sql)$/i.test(e.name)) out.push(p);
  }
}

describe("UT-grievance-leftover-scan (S-305)", () => {
  it("@E2E-595 every copy of the placeholder address is on the allowed list, and each allowed entry has a reason and is still needed", () => {
    const files: string[] = [];
    for (const d of ["src", "server", "docs", "data"]) walk(path.join(root, d), files);
    const hits = files.filter((f) => !f.endsWith(path.join("tests", "compliance", "grievance-contact.test.ts")) && fs.readFileSync(f, "utf8").toLowerCase().includes(PLACEHOLDER)).map((f) => path.relative(root, f).split(path.sep).join("/"));
    expect(hits.length).toBeGreaterThan(0); // the scan really looks: the source file itself is found
    const allowed = (h: string) => ALLOWED_PLACEHOLDER_COPIES.some((a) => (a.path.endsWith("/") ? h.startsWith(a.path) : h === a.path));
    expect(hits.filter((h) => !allowed(h)), "copies of the placeholder outside the allowed list").toEqual([]);
    for (const a of ALLOWED_PLACEHOLDER_COPIES) {
      expect(a.reason.length, a.path).toBeGreaterThan(10);
      expect(fs.existsSync(path.join(root, a.path)), `allowed path no longer exists: ${a.path}`).toBe(true);
    }
    // no screen source (src/) carries the address at all
    expect(hits.filter((h) => h.startsWith("src/"))).toEqual([]);
  });

  it("@E2E-595 an unconfigured contact carries no placeholder text at all", () => {
    expect(JSON.stringify(grievanceContact({} as NodeJS.ProcessEnv))).not.toContain(PLACEHOLDER);
  });
});
