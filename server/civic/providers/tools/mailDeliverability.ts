/**
 * Command: send a deliverability test mail through Brevo to addresses the OWNER supplies (S-179). RUN BY THE OWNER, never by an agent.
 *
 *   CIVIC_BREVO_API_KEY=... CIVIC_BREVO_SENDER_EMAIL=... \
 *   npx tsx server/civic/providers/tools/mailDeliverability.ts --yes-send-real-mail --to a@example.org --to b@example.org
 *   (or --to-file addresses.txt: one address per line, kept outside the repository)
 *
 * It REFUSES (exit 2, nothing sent) unless all of these hold:
 *   1. the flag --yes-send-real-mail is given,
 *   2. CIVIC_BREVO_API_KEY and CIVIC_BREVO_SENDER_EMAIL are set,
 *   3. at least one address is supplied with --to or --to-file, at most MAX_ADDRESSES, each a plain address.
 * It sends only to those addresses, one message each, with no code in it. The report holds counts and the provider's status classes only:
 * never an address, never the key. Open the received mail yourself and check the headers (SPF, DKIM, DMARC "pass") and the spam folder.
 * It uses the app's own adapter, so the daily cap (CIVIC_BREVO_DAILY_LIMIT) applies. The key is read from the environment and never printed.
 */
import fs from "node:fs";
import { BrevoMailProvider, brevoMailConfigFromEnv } from "../mailbrevo";
import { ProviderError, type FetchLike } from "../util";

export const MAX_ADDRESSES = 10;
export const REAL_SEND_FLAG = "--yes-send-real-mail";
const ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/;

export interface DeliverabilityRun {
  argv: string[];
  env: NodeJS.ProcessEnv;
  /** Stand-in for the network: tests pass one. When given, the report is headed SIMULATED. */
  fetchImpl?: FetchLike;
  readFile?: (p: string) => string;
  out?: (s: string) => void;
}
export interface DeliverabilityResult { exitCode: 0 | 1 | 2; sent: number; failed: number; refusal?: string }

export async function runDeliverability(r: DeliverabilityRun): Promise<DeliverabilityResult> {
  const out = r.out ?? ((s: string) => console.log(s));
  const read = r.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const refuse = (why: string): DeliverabilityResult => { out(`Refused, nothing sent: ${why}`); return { exitCode: 2, sent: 0, failed: 0, refusal: why }; };
  const addresses: string[] = [];
  let flag = false;
  for (let i = 0; i < r.argv.length; i++) {
    const a = r.argv[i];
    if (a === REAL_SEND_FLAG) flag = true;
    else if (a === "--to") addresses.push(String(r.argv[++i] ?? "").trim());
    else if (a === "--to-file") {
      try { addresses.push(...read(String(r.argv[++i] ?? "")).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))); }
      catch { return refuse("the address file could not be read"); }
    } else return refuse(`unknown option ${a.startsWith("-") ? a : "(an argument)"}`);
  }
  if (!flag) return refuse(`the flag ${REAL_SEND_FLAG} is missing (this command sends real mail)`);
  const cfg = brevoMailConfigFromEnv(r.env);
  if (!cfg.apiKey) return refuse("CIVIC_BREVO_API_KEY is not set");
  if (!cfg.senderEmail) return refuse("CIVIC_BREVO_SENDER_EMAIL is not set");
  if (addresses.length === 0) return refuse("no address list: give --to <address> or --to-file <file>");
  if (addresses.length > MAX_ADDRESSES) return refuse(`more than ${MAX_ADDRESSES} addresses`);
  if (addresses.some((a) => !ADDRESS.test(a))) return refuse("an entry in the address list is not a plain e-mail address");
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  let provider: BrevoMailProvider;
  try { provider = new BrevoMailProvider({ ...cfg, ...(r.fetchImpl ? { fetchImpl: r.fetchImpl } : {}) }); }
  catch (e) { return refuse(e instanceof ProviderError ? e.message : "the mail adapter could not be built"); }
  const stamp = new Date().toISOString();
  let sent = 0, failed = 0;
  const kinds: Record<string, number> = {};
  for (const to of unique) {
    try {
      await provider.send({ to, subject: "People Pulse deliverability test", text: `This is a deliverability test from People Pulse, sent ${stamp}. There is no code in it and nothing to do. The owner will check that it arrived in the inbox and not in spam.` });
      sent++;
    } catch (e) { failed++; const k = e instanceof ProviderError ? `${e.kind}${e.status ? ` ${e.status}` : ""}` : "error"; kinds[k] = (kinds[k] ?? 0) + 1; }
  }
  out([
    r.fetchImpl ? "SIMULATED deliverability test report (a stand-in provider, nothing was sent)" : "Deliverability test report",
    `time: ${stamp}`, `addresses given: ${unique.length}`, `accepted by the provider: ${sent}`, `refused or failed: ${failed}`,
    ...Object.entries(kinds).map(([k, n]) => `  failure ${k}: ${n}`),
    "Accepted means the provider took the message, not that it was delivered. Now open each inbox: check it is in the inbox, not spam, and that the message headers show SPF, DKIM and DMARC as pass.",
  ].join("\n"));
  return { exitCode: failed ? 1 : 0, sent, failed };
}

if (process.argv[1] && /mailDeliverability\.[cm]?[jt]s$/.test(process.argv[1].replace(/\\/g, "/"))) {
  runDeliverability({ argv: process.argv.slice(2), env: process.env }).then((r) => { process.exitCode = r.exitCode; });
}
