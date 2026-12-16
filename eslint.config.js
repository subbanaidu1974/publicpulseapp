// Minimal flat config (S-70). Goal: catch real bugs (unused vars, unreachable code, floating mistakes) without style noise.
// Style/type rules that the existing code base violates widely are downgraded to "off" and listed so they can be tightened later.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import { readFileSync } from "node:fs";
import path from "node:path";

// S-248: server code reaches a database through server/data. The files that still import node:sqlite are the ratchet list that
// tests/backend/syncDbGuard.test.ts keeps (it only shrinks), plus the SQLite adapter itself and the legacy/async bridge.
const legacySync = JSON.parse(readFileSync(path.join(import.meta.dirname, "tests", "backend", "legacy-sync-db-files.json"), "utf8")).files;
const NO_SQLITE = "Use the async data layer (server/data, `Db`) instead of node:sqlite (S-248). See docs/backend/README.md.";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "coverage/**", "playwright-report/**", "test-results/**", "data/**", "public/**", "**/*.cjs", "scripts/_probe*.ts"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,js,mjs}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/exhaustive-deps": "warn",
      "no-irregular-whitespace": "off", // Telugu / zero-width characters are deliberate in copy and moderation word lists
      "no-misleading-character-class": "off", // same: Indic combining marks in character classes
      "preserve-caught-error": "off",
      "no-self-assign": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      // Allow-listed noise (the code base uses these deliberately; revisit per story):
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-useless-escape": "warn",
      "no-control-regex": "off",
      "no-async-promise-executor": "off",
      "no-prototype-builtins": "off",
      "prefer-const": "warn",
    },
  },
  // plain Node scripts: no TypeScript checks them, so no-undef needs to know the Node globals they use
  { files: ["tools/story-wave-tracker/*.mjs", "deploy/mysql/drills/*.mjs", "deploy/backup/*.mjs"],languageOptions: { globals: { process: "readonly", console: "readonly" } } },
  {
    files: ["server/**/*.{ts,tsx,js,mjs}"],
    ignores: ["server/data/sqliteAdapter.ts", "server/civic/core/asyncBridge.ts", ...legacySync],
    rules: {
      "no-restricted-imports": ["error", { paths: [{ name: "node:sqlite", message: NO_SQLITE }, { name: "sqlite", message: NO_SQLITE }] }],
      "no-restricted-syntax": ["error",
        { selector: "ImportExpression[source.value='node:sqlite']", message: NO_SQLITE },
        { selector: "CallExpression[callee.name='require'][arguments.0.value='node:sqlite']", message: NO_SQLITE },
        { selector: "CallExpression[callee.property.name='getBuiltinModule'][arguments.0.value='node:sqlite']", message: NO_SQLITE },
      ],
    },
  },
);
