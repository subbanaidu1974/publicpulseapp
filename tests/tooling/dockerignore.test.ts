// The Dockerfile copies folders out of the build stage; a folder that .dockerignore drops is not there and the image build fails at deploy time.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8").split(/\r?\n/);

/** Whether .dockerignore leaves the path out: the last matching rule wins, "!" brings a path back. Only the plain and "dir/*" forms used here. */
function ignored(p: string): boolean {
  let out = false;
  for (const line of read(".dockerignore")) {
    if (!line || line.startsWith("#")) continue;
    const back = line.startsWith("!");
    const rule = back ? line.slice(1) : line;
    const re = new RegExp(`^${rule.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}(/|$)`);
    if (re.test(p)) out = !back;
  }
  return out;
}

describe("the image build context", () => {
  it("keeps every checked-in folder or file the Dockerfile copies from the build stage", () => {
    const sources = read("Dockerfile")
      .flatMap((l) => l.match(/^COPY --from=build \/app\/(\S+)/)?.[1] ?? [])
      .map((s) => s.replace(/\/\*[^/]*$/, ""))
      .filter((s) => fs.existsSync(path.join(root, s)) && s !== "dist" && s !== "node_modules");
    expect(sources).toContain("docs/backend");
    expect(sources.filter(ignored)).toEqual([]);
  });
});
