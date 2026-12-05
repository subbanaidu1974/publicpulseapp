/**
 * Expand-then-contract policy for data-layer migrations (S-249). One migration either EXPANDS (creates or adds, which the running code
 * ignores) or CONTRACTS (drops or renames, which is only safe once no running code uses the old object), never both. A mixed migration cannot
 * be rolled out without a stop, and on MySQL a failure half way leaves a state that neither the old nor the new code can use.
 * This is a text check on the migration SQL; comments and string literals are ignored.
 */
import type { Migration } from "./migrate";

const strip = (sql: string): string => sql.replace(/'(?:''|\\.|[^'\\])*'|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith("'") ? "''" : " ")).replace(/[`"]/g, "");

const EXPAND: [string, RegExp][] = [
  ["CREATE", /^CREATE\s+(?:(?:OR\s+REPLACE|UNIQUE|TEMPORARY|TEMP|FULLTEXT|SPATIAL)\s+)*(?:TABLE|INDEX|VIEW|TRIGGER)\b/i],
  ["ADD", /^ALTER\s+TABLE\s+\S+\s[\s\S]*?\bADD\b/i],
];
const CONTRACT: [string, RegExp][] = [
  ["DROP", /^DROP\s+(?:TEMPORARY\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\b/i],
  ["ALTER ... DROP", /^ALTER\s+TABLE\s+\S+\s[\s\S]*?\bDROP\s+(?!DEFAULT\b)/i],
  ["RENAME", /^(?:RENAME\s+TABLE\b|ALTER\s+TABLE\s+\S+\s[\s\S]*?\b(?:RENAME|CHANGE)\b)/i],
];

export function classify(sql: string): { expands: string[]; contracts: string[] } {
  const statements = strip(sql).split(";").map((x) => x.trim()).filter(Boolean);
  const hit = (rules: [string, RegExp][]) => [...new Set(statements.flatMap((st) => rules.filter(([, re]) => re.test(st)).map(([n]) => n)))];
  return { expands: hit(EXPAND), contracts: hit(CONTRACT) };
}

/** One line per migration (and engine) that both expands and contracts; empty when the list follows the policy. */
export function policyViolations(migrations: Migration[]): string[] {
  const out: string[] = [];
  for (const m of migrations) {
    const texts: [string, string | undefined][] = typeof m.sql === "string" ? [["any", m.sql]] : [["sqlite", m.sql.sqlite], ["mysql", m.sql.mysql]];
    for (const [engine, sql] of texts) {
      if (sql === undefined) continue;
      const c = classify(sql);
      if (c.expands.length && c.contracts.length) out.push(`${m.id} (${engine}): expands (${c.expands.join(", ")}) and contracts (${c.contracts.join(", ")}) in one migration; split it`);
    }
  }
  return out;
}
