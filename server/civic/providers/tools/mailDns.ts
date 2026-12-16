/**
 * Mail DNS check (S-179): looks at the SPF, DKIM and DMARC records of a sending domain and says what is good, missing or malformed.
 *
 * The lookups go through a `DnsResolver` that is passed in. Tests use a stand-in table (tests/civic/providers/maildns.test.ts); only the
 * command (./mailDnsCheck.ts, run by the OWNER) builds the real resolver. Agents never run it against a real domain.
 *
 * The rules are the general ones from RFC 7208 (SPF), RFC 6376 (DKIM) and RFC 7489 (DMARC). Which exact records a mail vendor wants (its include
 * host, its DKIM selectors) is the vendor's own documentation: pass them in (`requiredSpfInclude`, `dkimSelectors`) rather than trusting a default.
 * Only TXT lookups are used: a resolver that follows an alias (CNAME) to a TXT record, as the system one does, is enough for DKIM selectors that
 * the vendor publishes as aliases.
 */
export interface DnsResolver {
  /** TXT records of a name: each record is a list of strings (long records are split); a missing name rejects with code ENOTFOUND or ENODATA. */
  resolveTxt(name: string): Promise<string[][]>;
}

export type DnsStatus = "ok" | "warn" | "missing" | "malformed";
export interface DnsFinding { status: DnsStatus; name: string; record?: string; problems: string[] }
export interface MailDnsReport {
  domain: string;
  spf: DnsFinding;
  dmarc: DnsFinding;
  /** one entry per selector the caller asked for; empty when none was given (then `dkimChecked` is false) */
  dkim: { selector: string; finding: DnsFinding }[];
  dkimChecked: boolean;
  /** true only when SPF and DMARC are ok and every asked-for DKIM selector is ok (warnings do not count as ok) */
  allOk: boolean;
}

const NOT_FOUND = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "NOTFOUND"]);

async function txt(r: DnsResolver, name: string): Promise<string[] | "missing"> {
  try { return (await r.resolveTxt(name)).map((parts) => parts.join("")); }
  catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (NOT_FOUND.has(code)) return "missing";
    throw e; // a resolver fault (timeout, refused) is not "the record is missing": the caller must see it
  }
}

const finding = (status: DnsStatus, name: string, problems: string[], record?: string): DnsFinding => ({ status, name, ...(record !== undefined ? { record } : {}), problems });

/** Splits "k=v; k2=v2" into a map (names lower-cased, values trimmed). */
function tags(rec: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of rec.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) { const k = part.slice(0, i).trim().toLowerCase(); if (k && !m.has(k)) m.set(k, part.slice(i + 1).trim()); }
  }
  return m;
}

const SPF_LOOKUP_TERMS = /^[+\-~?]?(include|a|mx|ptr|exists|redirect)\b/i;

export function checkSpfRecords(domain: string, records: string[] | "missing", requiredInclude?: string): DnsFinding {
  if (records === "missing") return finding("missing", domain, ["the domain has no TXT records at all, so no SPF record"]);
  const spf = records.filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  if (spf.length === 0) return finding("missing", domain, ["no TXT record starts with v=spf1"]);
  if (spf.length > 1) return finding("malformed", domain, [`${spf.length} SPF records: a domain must have exactly one, or receivers answer a permanent error`], spf[0]);
  const rec = spf[0].trim();
  const terms = rec.split(/\s+/).slice(1);
  const problems: string[] = [];
  let status: DnsStatus = "ok";
  const bad = terms.filter((t) => !/^([+\-~?]?(all|include:[^\s:]+|a(:[^\s]+)?(\/\d+)?|mx(:[^\s]+)?(\/\d+)?|ptr(:[^\s]+)?|exists:[^\s]+|ip4:[0-9./]+|ip6:[0-9a-fA-F:./]+)|redirect=[^\s]+|exp=[^\s]+)$/i.test(t));
  if (bad.length) { status = "malformed"; problems.push(`unrecognised term(s): ${bad.slice(0, 3).join(" ")}`); }
  const all = terms.filter((t) => /^[+\-~?]?all$/i.test(t));
  const redirect = terms.some((t) => /^redirect=/i.test(t));
  if (all.length === 0 && !redirect) { status = status === "malformed" ? status : "warn"; problems.push("no closing all mechanism: receivers treat anything not listed as neutral"); }
  if (all.length > 1) { status = "malformed"; problems.push("more than one all mechanism"); }
  if (all.length === 1 && terms[terms.length - 1] !== all[0] && !redirect) { status = "malformed"; problems.push("the all mechanism is not last, so terms after it are ignored"); }
  if (all.length === 1) {
    const q = /^[+\-~?]/.test(all[0]) ? all[0][0] : "+";
    if (q === "+" || q === "?") { if (status === "ok") status = "warn"; problems.push(`all is "${q}all": it lets any server send as this domain; use ~all or -all`); }
  }
  const lookups = terms.filter((t) => SPF_LOOKUP_TERMS.test(t)).length;
  if (lookups > 10) { status = "malformed"; problems.push(`${lookups} terms need a DNS lookup here; more than 10 in total is a permanent error (included records add more)`); }
  if (requiredInclude && !terms.some((t) => t.toLowerCase() === `include:${requiredInclude.toLowerCase()}`)) {
    if (status === "ok" || status === "warn") status = "warn";
    problems.push(`does not include ${requiredInclude} (the vendor's SPF host the owner named)`);
  }
  return finding(status, domain, problems, rec);
}

export function checkDmarcRecords(domain: string, records: string[] | "missing"): DnsFinding {
  const name = `_dmarc.${domain}`;
  if (records === "missing") return finding("missing", name, ["no TXT record at the _dmarc name"]);
  const d = records.filter((r) => /^v=DMARC1\s*(;|$)/i.test(r.trim()));
  if (d.length === 0) return finding("missing", name, ["no TXT record at the _dmarc name starts with v=DMARC1"]);
  if (d.length > 1) return finding("malformed", name, ["more than one DMARC record: receivers ignore all of them"], d[0]);
  const rec = d[0].trim(), t = tags(rec), problems: string[] = [];
  let status: DnsStatus = "ok";
  const p = (t.get("p") ?? "").toLowerCase();
  if (!p) { status = "malformed"; problems.push("the p= policy tag is missing (required)"); }
  else if (!["none", "quarantine", "reject"].includes(p)) { status = "malformed"; problems.push(`p=${p} is not none, quarantine or reject`); }
  else if (p === "none") { status = "warn"; problems.push("p=none only watches: nothing is done with mail that fails; fine to start with, tighten later"); }
  if (!/^v=DMARC1/i.test(rec) || [...rec.matchAll(/(^|;)\s*v=/gi)].length !== 1) { status = "malformed"; problems.push("v=DMARC1 must be the first and only version tag"); }
  for (const tag of ["rua", "ruf"]) {
    const v = t.get(tag);
    if (v !== undefined && !v.split(",").every((u) => /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+(!\d+[kmgt]?)?$/i.test(u.trim()))) { status = "malformed"; problems.push(`${tag}= is not a list of mailto: addresses`); }
  }
  if (t.get("pct") !== undefined && !/^(100|[1-9]?\d)$/.test(t.get("pct")!)) { status = "malformed"; problems.push("pct= is not a number from 0 to 100"); }
  if (!t.has("rua") && status === "ok") { status = "warn"; problems.push("no rua= address: you will get no aggregate reports"); }
  return finding(status, name, problems, rec);
}

export function checkDkimRecords(domain: string, selector: string, records: string[] | "missing"): DnsFinding {
  const name = `${selector}._domainkey.${domain}`;
  if (records === "missing") return finding("missing", name, ["no TXT record (or alias to one) at this selector"]);
  const first = records.find((r) => /(^|;)\s*p\s*=/i.test(r)) ?? records[0];
  if (records.length === 0 || !first) return finding("missing", name, ["the name exists but has no TXT record"]);
  const t = tags(first), problems: string[] = [];
  let status: DnsStatus = "ok";
  if (t.has("v") && t.get("v")!.toUpperCase() !== "DKIM1") { status = "malformed"; problems.push("v= is not DKIM1"); }
  const k = (t.get("k") ?? "rsa").toLowerCase();
  if (!["rsa", "ed25519"].includes(k)) { status = "malformed"; problems.push(`k=${k} is not rsa or ed25519`); }
  if (!t.has("p")) { status = "malformed"; problems.push("no p= public key"); }
  else if (t.get("p")!.replace(/\s+/g, "") === "") { status = "malformed"; problems.push("p= is empty: this key has been revoked"); }
  else {
    const p = t.get("p")!.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(p)) { status = "malformed"; problems.push("p= is not base64"); }
    else if (k === "rsa" && p.length < 200) { if (status === "ok") status = "warn"; problems.push("the RSA key looks shorter than 1024 bits"); }
  }
  if ((t.get("t") ?? "").split(":").map((x) => x.trim().toLowerCase()).includes("y") && status === "ok") { status = "warn"; problems.push("t=y marks the key as in testing: receivers may ignore failures"); }
  return finding(status, name, problems, first.length > 120 ? first.slice(0, 117) + "..." : first);
}

export interface MailDnsOptions { dkimSelectors?: string[]; requiredSpfInclude?: string }

const validDomain = (d: string): boolean => d.length <= 253 && /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(d);

export async function checkMailDomain(rawDomain: string, resolver: DnsResolver, opts: MailDnsOptions = {}): Promise<MailDnsReport> {
  const domain = rawDomain.trim().replace(/\.$/, "").toLowerCase();
  if (!validDomain(domain)) throw new Error("not a domain name");
  const selectors = [...new Set((opts.dkimSelectors ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))];
  for (const s of selectors) if (!/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/.test(s)) throw new Error("not a DKIM selector");
  const spf = checkSpfRecords(domain, await txt(resolver, domain), opts.requiredSpfInclude);
  const dmarc = checkDmarcRecords(domain, await txt(resolver, `_dmarc.${domain}`));
  const dkim: MailDnsReport["dkim"] = [];
  for (const selector of selectors) dkim.push({ selector, finding: checkDkimRecords(domain, selector, await txt(resolver, `${selector}._domainkey.${domain}`)) });
  const allOk = spf.status === "ok" && dmarc.status === "ok" && selectors.length > 0 && dkim.every((d) => d.finding.status === "ok");
  return { domain, spf, dmarc, dkim, dkimChecked: selectors.length > 0, allOk };
}

/** Plain-text report for the owner. */
export function formatMailDnsReport(r: MailDnsReport): string {
  const line = (label: string, f: DnsFinding) => [`${label.padEnd(8)} ${f.status.toUpperCase().padEnd(9)} ${f.name}`, ...f.problems.map((p) => `           - ${p}`)].join("\n");
  const out = [`Mail DNS check for ${r.domain}`, line("SPF", r.spf), line("DMARC", r.dmarc)];
  if (!r.dkimChecked) out.push("DKIM     NOT CHECKED: no selector was given (the vendor's dashboard names its DKIM selectors; pass each with --selector)");
  for (const d of r.dkim) out.push(line("DKIM", d.finding));
  out.push(r.allOk ? "Result: all records are present and well formed." : "Result: not ready: fix the items above (a warning is not a failure but should be read).");
  return out.join("\n");
}
