import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { collectRows, renderCsv } from "../../scripts/panchayat-telugu-review";

describe("panchayat Telugu review pack (S-218)", () => {
  const rows = collectRows();

  it("finds the panchayat strings", () => {
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.every((r) => r.key.startsWith("an2.pn.") || r.key === "an2.na")).toBe(true);
  });

  it("gives every row English and Telugu, or flags the gap", () => {
    for (const r of rows) {
      expect(r.english.trim(), r.key).not.toBe("");
      expect(r.telugu.trim() !== "" || r.notes !== "", r.key).toBe(true);
      expect(r.telugu === "" || /[ఀ-౿]/.test(r.telugu), `${r.key} has no Telugu script`).toBe(true);
    }
  });

  it("has no duplicate key and leaves the reviewer column empty", () => {
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    expect(rows.every((r) => r.reviewer === "")).toBe(true);
  });

  it("writes a BOM-prefixed CSV and keeps the committed files current", () => {
    expect(renderCsv(rows).charCodeAt(0)).toBe(0xfeff);
    const committed = fs.readFileSync("docs/data/panchayat-telugu-review.csv", "utf8");
    const eol = (t: string) => t.replace(/\r\n/g, "\n"); // a Windows checkout may turn LF into CRLF
    expect(eol(committed)).toBe(eol(renderCsv(rows)));
  });
});
