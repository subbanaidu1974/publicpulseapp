import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { applyReview, ReviewRefused } from "../../scripts/panchayat-telugu-apply";
import { collectRows, renderCsv } from "../../scripts/panchayat-telugu-review";
import { RESULT_COLUMNS, renderCheckSheet, SHEET_COLUMNS, STEPS } from "../../scripts/panchayat-checksheet";

const source = () => fs.readFileSync("src/components/analytics/analyticsText.ts", "utf8");
/** A review file made from the real pack, with the reviewer's cell filled for the first `n` rows and empty for the rest. */
function review(n: number, text = (k: string) => `సమీక్ష ${k}`): string {
  const rows = collectRows().map((r, i) => ({ ...r, reviewer: i < n ? text(r.key) : "" }));
  return renderCsv(rows);
}
const total = collectRows().length;

describe("@E2E-582 the apply command applies filled rows", () => {
  it("replaces the Telugu of each filled key in the Telugu table only, and keeps the line endings", () => {
    const src = source();
    const r = applyReview(review(total), src);
    expect(r.applied.length).toBe(total);
    expect(r.leftAsDraft).toEqual([]);
    expect(r.source).toContain('"an2.pn.title": "సమీక్ష an2.pn.title"');
    // English is untouched
    expect(r.source).toContain('"an2.pn.title": "Panchayat elections"');
    expect(r.source.includes("\r\n")).toBe(src.includes("\r\n"));
    expect(r.source.split("\n").length).toBe(src.split("\n").length);
  });
  it("applies a part of the file when told to", () => {
    const r = applyReview(review(3), source(), { partial: true });
    expect(r.applied.length).toBe(3);
    expect(r.leftAsDraft.length).toBe(total - 3);
    const key = collectRows()[5].key;
    expect(r.source).not.toContain(`"${key}": "సమీక్ష`);
  });
  it("refuses text without Telugu, an unknown key and a repeated key", () => {
    expect(() => applyReview(review(total, () => "english only"), source())).toThrow(ReviewRefused);
    expect(() => applyReview(review(total).replace('"an2.pn.title"', '"an2.nope"'), source())).toThrow(/not a panchayat string/);
    const csv = review(total); const line = csv.split("\r\n")[1];
    expect(() => applyReview(csv + line + "\r\n", source())).toThrow(/appears twice/);
  });
  it("refuses a Telugu key that does not exist in the app text", () => {
    const csv = review(total).replace('"an2.pn.title"', '"an2.pn.zzz"');
    expect(() => applyReview(csv, source())).toThrow(/no Telugu entry exists/);
  });
});

describe("@E2E-583 the apply command refuses empty rows without the partial flag", () => {
  it("refuses a file with an empty row and says how to go on", () => {
    expect(() => applyReview(review(total - 1), source())).toThrow(/empty "Reviewer's Telugu".*--partial/);
  });
  it("refuses the unfilled pack as it is generated, and a file with no rows filled even with --partial", () => {
    expect(() => applyReview(review(0), source())).toThrow(ReviewRefused);
    expect(() => applyReview(review(0), source(), { partial: true })).toThrow(/nothing to apply/);
  });
  it("refuses a file without the expected columns", () => {
    expect(() => applyReview("a,b\r\n1,2\r\n", source())).toThrow(/must have the columns/);
  });
});

describe("@E2E-584 the review pack includes the S-209 strings", () => {
  it("lists the undivided-state note, headings and reasons, each with a Telugu draft", () => {
    const keys = collectRows().filter((r) => r.key.startsWith("an2.pn.und.")).map((r) => r.key);
    for (const k of ["an2.pn.und.title", "an2.pn.und.note", "an2.pn.und.unresolved", "an2.pn.und.reason.no_mandal_given"]) expect(keys).toContain(k);
    expect(collectRows().filter((r) => r.key.startsWith("an2.pn.und.")).every((r) => r.telugu !== "" && r.reviewer === "")).toBe(true);
  });
  it("the committed CSV is the regenerated pack", () => {
    const committed = fs.readFileSync("docs/data/panchayat-telugu-review.csv", "utf8");
    expect(committed.replace(/\r\n/g, "\n")).toBe(renderCsv(collectRows()).replace(/\r\n/g, "\n"));
    expect(committed).toContain("an2.pn.und.note");
  });
});

describe("@E2E-585 the screen-reader check sheet has empty result columns", () => {
  it("has the steps and leaves every result cell empty", () => {
    expect(STEPS.length).toBeGreaterThanOrEqual(10);
    const lines = renderCheckSheet().split("\r\n").filter((l) => l.startsWith("|"));
    expect(lines.length).toBe(STEPS.length + 2);
    const nResult = RESULT_COLUMNS.length;
    for (const l of lines.slice(2)) {
      const cells = l.replace(/^\| /, "").replace(/ \|$/, "").split(/ \| /);
      expect(cells.length).toBe(SHEET_COLUMNS.length);
      expect(cells.slice(-nResult).every((c) => c.trim() === "")).toBe(true);
    }
    expect(renderCheckSheet()).toMatch(/Nobody has run this check yet/);
  });
  it("the committed sheet is the generated one", () => {
    expect(fs.readFileSync("docs/PANCHAYAT_SCREEN_READER_CHECKSHEET.md", "utf8").replace(/\r\n/g, "\n")).toBe(renderCheckSheet().replace(/\r\n/g, "\n"));
  });
});
