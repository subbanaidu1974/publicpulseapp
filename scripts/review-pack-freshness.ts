/**
 * Run before sending the crypto review pack or the red-team scope (S-181): lists every file whose last commit or line count differs
 * from what the document says. Read-only, needs git history. Exit 1 while anything differs. It is deliberately not part of CI: a code
 * change would fail every build until somebody re-read the pack.
 *   npx tsx scripts/review-pack-freshness.ts
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DOCS = ["docs/gate/evidence/crypto-review-pack.md", "docs/RED_TEAM_SCOPE.md"];

export interface Listed { file: string; hash: string; lines: number | null }

/** Table rows with backticked source paths and commit ids; a bare number cell is the file's line count. */
export function listed(md: string): Listed[] {
  const out: Listed[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const ticks = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const files = ticks.filter((t) => /^(server|src|scripts)\/[\w./-]+\.tsx?$/.test(t));
    const hashes = ticks.filter((t) => /^[0-9a-f]{7,12}$/.test(t));
    if (!files.length || !hashes.length) continue;
    const count = files.length === 1 ? line.split("|").map((c) => c.trim()).find((c) => /^\d+$/.test(c)) : undefined;
    files.forEach((file, i) => out.push({ file, hash: hashes[Math.min(i, hashes.length - 1)], lines: count ? Number(count) : null }));
  }
  return out;
}

export function stale(root: string): string[] {
  const out: string[] = [];
  for (const doc of DOCS) {
    for (const r of listed(fs.readFileSync(path.join(root, doc), "utf8"))) {
      const last = execFileSync("git", ["log", "-1", "--format=%h", "--abbrev=7", "--", r.file], { cwd: root }).toString().trim();
      if (!last.startsWith(r.hash.slice(0, 7))) out.push(`${doc}: ${r.file} says ${r.hash}, last changed in ${last}`);
      const lines = fs.readFileSync(path.join(root, r.file), "utf8").split("\n").length - 1;
      if (r.lines !== null && r.lines !== lines) out.push(`${doc}: ${r.file} says ${r.lines} lines, has ${lines}`);
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = stale(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  console.log(found.length ? found.join("\n") : "review pack and scope match the current files");
  process.exit(found.length ? 1 : 0);
}
