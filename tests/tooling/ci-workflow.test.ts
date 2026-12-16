import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { emptyPmtiles } from "./basemap-fixture";

const root = path.resolve(import.meta.dirname, "..", "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8").split("\r\n").join("\n");

describe("CI workflow", () => {
  it("@E2E-420 every .mjs script with a shebang is checked out with LF (CRLF breaks the import on Windows)", () => {
    const files = git("ls-files", "*.mjs").split("\n").filter(Boolean).filter((f) => readFileSync(path.join(root, f), "utf8").startsWith("#!"));
    expect(files).toContain("tools/deploy-tracker/server.mjs");
    for (const line of git("check-attr", "eol", "--", ...files).split("\n").filter(Boolean)) expect(line).toMatch(/: eol: lf$/);
  });

  const steps = ci.split(/\n(?= {6}- )/);

  it("@E2E-421 every report the gate reads is written by exactly one step with a json reporter, and uploaded", () => {
    const gate = steps.find((s) => s.includes("npm run tracker -- --check"))!;
    const reports = [...gate.matchAll(/--report (\S+)/g)].map((m) => m[1]);
    expect(reports).toEqual(["vitest.json", "vitest-mysql.json", "playwright.json", "playwright-built.json", "playwright-built-media.json", "playwright-mysql-deadline.json"]);
    const upload = steps.find((s) => s.includes("upload-artifact") && /name: reports\n/.test(s))!;
    for (const file of reports) {
      const writers = steps.filter((s) => s.includes(`--outputFile.json=${file}`) || s.includes(`PLAYWRIGHT_JSON_OUTPUT_NAME: ${file}`));
      expect(writers, file).toHaveLength(1);
      expect(writers[0], file).toMatch(/--reporter=([a-z]+,)*([a-z]+,)?json\b/);
      expect(upload.split("\n").map((l) => l.trim()), file).toContain(file);
    }
  });

  it("@E2E-425 the stand-in map background is a PMTiles v3 archive and is what the E2E step serves", () => {
    const b = emptyPmtiles();
    expect([b.toString("ascii", 0, 7), b[7]]).toEqual(["PMTiles", 3]);
    const at = (i: number) => Number(b.readBigUInt64LE(8 + i * 8));
    expect(at(0) + at(1)).toBe(at(2)); // metadata follows the root directory
    expect(at(6) + at(7)).toBe(b.length); // tile data ends the file
    expect(steps.find((s) => s.includes("--reporter=list,html,json"))).toContain("BASEMAP_FILE: ${{ runner.temp }}/ap-tg.pmtiles");
    expect(ci).toContain('tests/tooling/basemap-fixture.ts "$RUNNER_TEMP/ap-tg.pmtiles"');
  });

  it("@E2E-424 the MySQL job runs every both-engine suite and fails on a left-over database; the gate job has its own MySQL", () => {
    const job = (name: string) => ci.split(/\n(?= {2}[a-z]+:\n)/).find((s) => s.startsWith(`  ${name}:\n`))!;
    expect(job("mysql")).toContain("run: npm run test:mysql\n");
    expect(job("mysql")).toContain("MYSQL_TEST_STRICT_LEAKS: '1'");
    expect(job("checks")).toContain("image: mysql:8.4");
    expect(job("checks")).toContain("run: npm run test:mysql -- ");
    // the browser suite on MySQL: the switch is the server script's alone, never PP_* for the whole run
    expect(job("appmysql")).toContain("E2E_MYSQL_URL: mysql://");
    expect(job("appmysql")).toContain("run: npx playwright test\n");
    expect(job("appmysql")).not.toMatch(/^\s+PP_[A-Z_]+:/m);
  });
});
