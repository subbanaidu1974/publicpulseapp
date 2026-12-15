/**
 * Command: check the SPF, DKIM and DMARC records of a sending domain (S-179). RUN BY THE OWNER, never by an agent: it asks real DNS servers.
 *
 *   npx tsx server/civic/providers/tools/mailDnsCheck.ts <domain> [--selector <name>]... [--spf-include <host>] [--json]
 *
 * Exit code 0: every record is ok. 1: at least one is missing, malformed or only a warning. 2: wrong use or a DNS fault.
 * Only reads public DNS records. Sends nothing and needs no key.
 */
import dns from "node:dns/promises";
import { checkMailDomain, formatMailDnsReport, type DnsResolver } from "./mailDns";

export const systemResolver: DnsResolver = { resolveTxt: (name) => dns.resolveTxt(name) };

export async function runMailDnsCheck(argv: string[], resolver: DnsResolver = systemResolver, out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const selectors: string[] = [];
  let domain = "", include: string | undefined, json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--selector") selectors.push(argv[++i] ?? "");
    else if (a === "--spf-include") include = argv[++i];
    else if (a === "--json") json = true;
    else if (a.startsWith("-")) { out(`unknown option ${a}`); return 2; }
    else if (!domain) domain = a;
    else { out("only one domain at a time"); return 2; }
  }
  if (!domain) { out("usage: mailDnsCheck <domain> [--selector <name>]... [--spf-include <host>] [--json]"); return 2; }
  try {
    const report = await checkMailDomain(domain, resolver, { dkimSelectors: selectors, requiredSpfInclude: include });
    out(json ? JSON.stringify(report, null, 2) : formatMailDnsReport(report));
    return report.allOk ? 0 : 1;
  } catch (e) { out(`could not check: ${e instanceof Error ? e.message : "unknown error"}`); return 2; }
}

if (process.argv[1] && /mailDnsCheck\.[cm]?[jt]s$/.test(process.argv[1].replace(/\\/g, "/"))) {
  runMailDnsCheck(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
