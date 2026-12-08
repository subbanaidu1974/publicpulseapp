import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
    expect(reports).toEqual(["vitest.json", "vitest-mysql.json", "playwright.json", "playwright-built.json"]);
    const upload = steps.find((s) => s.includes("upload-artifact"))!;
    for (const file of reports) {
      const writers = steps.filter((s) => s.includes(`--outputFile.json=${file}`) || s.includes(`PLAYWRIGHT_JSON_OUTPUT_NAME: ${file}`));
      expect(writers, file).toHaveLength(1);
      expect(writers[0], file).toMatch(/--reporter=([a-z]+,)*([a-z]+,)?json\b/);
      expect(upload.split("\n").map((l) => l.trim()), file).toContain(file);
    }
  });

  it("@E2E-424 the MySQL job runs every both-engine suite and fails on a left-over database; the gate job has its own MySQL", () => {
    const job = (name: string) => ci.split(/\n(?= {2}[a-z]+:\n)/).find((s) => s.startsWith(`  ${name}:\n`))!;
    expect(job("mysql")).toContain("run: npm run test:mysql\n");
    expect(job("mysql")).toContain("MYSQL_TEST_STRICT_LEAKS: '1'");
    expect(job("checks")).toContain("image: mysql:8.4");
    expect(job("checks")).toContain("run: npm run test:mysql -- ");
  });
});
