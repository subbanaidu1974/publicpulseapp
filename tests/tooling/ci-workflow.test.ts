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

  it("@E2E-421 the json report name is set on the step that runs the json reporter, and the gate reads that file", () => {
    const steps = ci.split(/\n(?= {6}- )/);
    const writers = steps.filter((s) => s.includes("PLAYWRIGHT_JSON_OUTPUT_NAME: playwright.json"));
    expect(writers).toHaveLength(1);
    expect(writers[0]).toContain("--reporter=list,html,json");
    expect(steps.find((s) => s.includes("npm run tracker -- --check"))).toContain("--report playwright.json");
  });
});
