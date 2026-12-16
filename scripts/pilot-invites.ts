/**
 * Makes the closed-pilot invitation file (S-182, the file PILOT_INVITES_FILE of S-308) from the operator's list of invited people.
 *
 *   npx tsx scripts/pilot-invites.ts --in <list.csv> --out <invites.txt> [--mandals "A,B"] [--force] [--allow-dev-key]
 *   container: node dist/scripts/pilot-invites.cjs --in ... --out ...
 *
 * Input, one person per line: "<mobile number or e-mail address>,<mandal>". Lines starting with # and a "contact,mandal" header are
 * skipped. Output: "<keyed hash> <mandal>" lines; no number or address is written to it, and none is ever printed (problems are reported
 * by line number). Both files must be outside a git working tree. Nothing is written when any line is wrong.
 *
 * The hashes only match on a server that uses the SAME key, so run this with the server's key settings (normally on the server itself).
 * The public development key is refused unless --allow-dev-key: a file made with it would silently turn every invited person away.
 */
import fs from "node:fs";
import path from "node:path";
import { getKeys, isDevKeyProvider, migrate } from "../server/civic/core";
import { isBlockedEmailDomain, emailKey, normalizeEmail } from "../server/civic/identity/email";
import { PILOT_MAX_MANDALS } from "../server/civic/identity/pilot";
import { normPhone } from "../server/civic/identity/routes";
import { installProvidersFromEnv } from "../server/civic/providers/install";
import { isKeyProviderV2 } from "../server/civic/providers/keys";

export interface InviteResult { lines: string[]; problems: string[]; perMandal: Record<string, number>; repeated: number }

/** Pure part: turn the list into hash lines. `hash` receives the value the accounts are keyed by ("+91…" or "email:…"). */
export function buildInvites(csv: string, mandals: string[], hash: (value: string) => string): InviteResult {
  const allowed = new Map(mandals.map((m) => [m.toLowerCase(), m]));
  const seen = new Map<string, string>();
  const out: InviteResult = { lines: [], problems: [], perMandal: {}, repeated: 0 };
  csv.replace(/^﻿/, "").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const cells = line.split(",").map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim());
    if (cells[0].toLowerCase() === "contact") return;
    const bad = (why: string) => { out.problems.push(`line ${i + 1}: ${why}`); };
    if (cells.length !== 2 || !cells[0] || !cells[1]) return bad("expected two values, contact and mandal");
    const [contact, mandalRaw] = cells;
    const email = contact.includes("@") ? normalizeEmail(contact) : null;
    const phone = contact.includes("@") ? null : normPhone(contact);
    if (!email && !phone) return bad("not an Indian mobile number or a usable e-mail address");
    if (email && isBlockedEmailDomain(email)) return bad("temporary e-mail domain, sign-up would refuse it");
    const mandal = allowed.get(mandalRaw.toLowerCase());
    if (!mandal) return bad("mandal is not one of the pilot mandals");
    const value = phone ?? emailKey(email!);
    const before = seen.get(value);
    if (before !== undefined) {
      if (before !== mandal) return bad("same person already listed under another mandal");
      out.repeated++;
      return;
    }
    seen.set(value, mandal);
    out.lines.push(`${hash(value)} ${mandal}`);
    out.perMandal[mandal] = (out.perMandal[mandal] ?? 0) + 1;
  });
  return out;
}

export function insideGitTree(file: string): boolean {
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log): Promise<number> {
  const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const inFile = arg("--in"), outFile = arg("--out");
  if (!inFile || !outFile) { log("usage: pilot-invites --in <list.csv> --out <invites.txt> [--mandals \"A,B\"] [--force] [--allow-dev-key]"); return 2; }
  const mandals = [...new Map((arg("--mandals") ?? env.PILOT_MANDALS ?? "").split(",").map((m) => m.trim()).filter(Boolean).map((m) => [m.toLowerCase(), m])).values()];
  if (!mandals.length || mandals.length > PILOT_MAX_MANDALS) { log(`name 1 to ${PILOT_MAX_MANDALS} mandals with --mandals or PILOT_MANDALS (got ${mandals.length})`); return 2; }
  for (const f of [inFile, outFile]) if (insideGitTree(f)) { log(`refused: ${f} is inside a git working tree; keep invitation files outside git`); return 2; }
  if (path.resolve(inFile) === path.resolve(outFile)) { log("refused: --out is the same file as --in"); return 2; }
  if (fs.existsSync(outFile) && !argv.includes("--force")) { log(`refused: ${outFile} exists (use --force to replace it)`); return 2; }

  installProvidersFromEnv(env);
  if (isDevKeyProvider() && !env.CIVIC_DEV_MASTER_KEY && !argv.includes("--allow-dev-key")) {
    log("refused: no server key is set (CIVIC_DEV_MASTER_KEY or a key service). Run this with the server's settings. --allow-dev-key is for local tries only.");
    return 2;
  }
  const keys = getKeys();
  if (isKeyProviderV2(keys)) { migrate(); await keys.warm(); }

  const r = buildInvites(fs.readFileSync(inFile, "utf8"), mandals, (v) => keys.hmac("phone", v));
  if (r.problems.length) { for (const p of r.problems) log(p); log(`nothing written: ${r.problems.length} line(s) to fix`); return 1; }
  if (!r.lines.length) { log("nothing written: the list names nobody"); return 1; }
  fs.writeFileSync(outFile, ["# pilot invitations: keyed hash and mandal; keep outside git", ...r.lines, ""].join("\n"), { encoding: "utf8", mode: 0o600 });
  log(`wrote ${r.lines.length} invitation(s) to ${outFile}; repeated lines ignored: ${r.repeated}`);
  for (const [m, n] of Object.entries(r.perMandal)) log(`  ${m}: ${n}`);
  log("now delete the input list, or keep it where the notice you gave says it is kept");
  return 0;
}

if (/pilot-invites\.(ts|cjs)$/.test(process.argv[1] ?? "")) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String((e as Error).message)); process.exit(1); });
