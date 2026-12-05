import path from "node:path";
import fs from "node:fs";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

/**
 * S-248: ESLint refuses a node:sqlite import in new server code. The snippets are linted in memory under a path that does not exist,
 * with the repository's own eslint.config.js, so this proves the rule that `npm run lint:eslint` applies.
 */
const ROOT = path.resolve(__dirname, "../..");
const eslint = new ESLint({ cwd: ROOT });
const RULES = ["no-restricted-imports", "no-restricted-syntax"];
const hits = async (code: string, file: string) => {
  const [res] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return res.messages.filter((m) => m.severity === 2 && RULES.includes(m.ruleId ?? ""));
};
const STATIC = 'import { DatabaseSync } from "node:sqlite";\nexport const open = () => new DatabaseSync(":memory:");\n';

describe("new server code cannot import node:sqlite (S-248) @E2E-300", () => {
  it("a static import in a new server file is an error that points at the data layer", async () => {
    for (const file of ["server/civic/newthing/store.ts", "server/newmodule.ts", "server/data/repos/newrepo.ts"]) {
      const found = await hits(STATIC, file);
      expect(found, file).toHaveLength(1);
      expect(found[0].message).toContain("server/data");
    }
  }, 60_000);

  it("type-only, re-export, dynamic and require forms are errors too", async () => {
    const forms = [
      'import type { DatabaseSync } from "node:sqlite";\nexport type H = DatabaseSync;\n',
      'export { DatabaseSync } from "node:sqlite";\n',
      'export const load = () => import("node:sqlite");\n',
      'export const load = () => require("node:sqlite");\n',
      'export const load = () => process.getBuiltinModule("node:sqlite");\n',
    ];
    for (const code of forms) expect(await hits(code, "server/civic/newthing/store.ts"), code).toHaveLength(1);
  }, 60_000);

  it("the adapter, the bridge and the files on the ratchet list may still import it; code outside server/ is unaffected", async () => {
    const listed: string[] = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/backend/legacy-sync-db-files.json"), "utf8")).files;
    for (const file of ["server/data/sqliteAdapter.ts", "server/civic/core/asyncBridge.ts", listed[0], "tests/backend/anything.test.ts"]) {
      expect(await hits(STATIC, file), file).toHaveLength(0);
    }
  }, 60_000);
});
