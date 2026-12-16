import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { collectRows, HEAD, parseCsv, renderCsv, SHEET } from "../../scripts/telugu-s183-review";

describe("Telugu review sheet (S-183)", () => {
  it("the committed sheet matches the strings the screens use today", () => {
    const sheet = parseCsv(fs.readFileSync(SHEET, "utf8"));
    expect(sheet[0]).toEqual(HEAD);
    // the reviewer's two columns are theirs; only the four source columns are compared
    expect(sheet.slice(1).map((r) => r.slice(0, 4)), "run: npx tsx scripts/telugu-s183-review.ts").toEqual(collectRows().map((r) => [r.key, r.where, r.english, r.telugu]));
  });

  it("covers portfolios, the office-holder screen, the e-mail screens and the code e-mail, each with Telugu", () => {
    const rows = collectRows();
    for (const key of ["portfolio:Health", "c.email", "c.addphone.title", "c.login.wrongEmail", "email.code.message"]) expect(rows.map((r) => r.key)).toContain(key);
    expect(rows.some((r) => r.key.startsWith("ppl.leaders."))).toBe(true);
    for (const r of rows) expect(/[ఀ-౿]/.test(r.telugu), `${r.key} has no Telugu`).toBe(true);
  });

  it("round-trips quotes and commas", () => {
    expect(parseCsv(renderCsv([{ key: "k", where: "w", english: 'say "yes", then', telugu: "అవును" }]))[1].slice(0, 4)).toEqual(["k", "w", 'say "yes", then', "అవును"]);
  });
});
