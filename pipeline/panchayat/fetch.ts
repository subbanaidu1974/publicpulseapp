/**
 * S-212: fetch one approved file. Two requests at most (robots.txt, then the file), a pause between them, a generic User-Agent with no contact or
 * personal detail, no redirects followed, a size cap. robots.txt is honoured; when it cannot be read for any reason other than "there is none", nothing is fetched.
 */
export const USER_AGENT = "PeoplePulse-data/1.0 (public-data pipeline; low volume)";
const AGENT_TOKEN = "peoplepulse-data";
export const MAX_BYTES = 20 * 1024 * 1024;
const MAX_CRAWL_DELAY_S = 120;

export class FetchRefused extends Error {
  constructor(message: string) { super(message); this.name = "FetchRefused"; }
}

interface Group { agents: string[]; rules: { allow: boolean; path: string }[]; delay: number | null }

function parseRobots(text: string): Group[] {
  const groups: Group[] = [];
  let g: Group | null = null, collectingAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (!g || !collectingAgents) { g = { agents: [], rules: [], delay: null }; groups.push(g); }
      g.agents.push(value.toLowerCase()); collectingAgents = true;
    } else if (g) {
      collectingAgents = false;
      if ((key === "allow" || key === "disallow") && value) g.rules.push({ allow: key === "allow", path: value });
      else if (key === "crawl-delay" && /^\d+(\.\d+)?$/.test(value)) g.delay = Number(value);
    }
  }
  return groups;
}

const pattern = (path: string): RegExp => {
  const end = path.endsWith("$");
  const body = (end ? path.slice(0, -1) : path).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${body}${end ? "$" : ""}`);
};

/** Does robots.txt allow this path for our agent? The longest matching rule wins; allow wins a tie. */
export function robotsVerdict(text: string, pathAndQuery: string): { allowed: boolean; crawlDelay: number | null; rule: string | null } {
  const groups = parseRobots(text);
  // A group is ours when it names our product token or its first word; a shorter fragment of the token is somebody else's robot.
  let mine = groups.filter((g) => g.agents.some((a) => a === AGENT_TOKEN || a === AGENT_TOKEN.split("-")[0]));
  if (!mine.length) mine = groups.filter((g) => g.agents.includes("*"));
  const hits = mine.flatMap((g) => g.rules).filter((r) => pattern(r.path).test(pathAndQuery)).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  const delays = mine.map((g) => g.delay).filter((d): d is number => d !== null);
  return { allowed: hits.length === 0 || hits[0].allow, crawlDelay: delays.length ? Math.max(...delays) : null, rule: hits[0] ? `${hits[0].allow ? "Allow" : "Disallow"}: ${hits[0].path}` : null };
}

export interface FetchOptions { fetchImpl?: typeof fetch; delayMs?: number; maxBytes?: number; sleep?: (ms: number) => Promise<void> }

const loopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";

async function get(url: string, f: typeof fetch): Promise<Response> {
  try { return await f(url, { headers: { "User-Agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(60_000) }); }
  catch (e) { throw new FetchRefused(`could not reach ${new URL(url).host}: ${(e as Error).message}`); }
}

export async function fetchApproved(url: string, opts: FetchOptions = {}): Promise<Buffer> {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) throw new FetchRefused("only https URLs are fetched");
  if (u.username || u.password) throw new FetchRefused("a URL carrying credentials is refused");
  const f = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const robots = await get(`${u.origin}/robots.txt`, f);
  let delayMs = opts.delayMs ?? 2000;
  if (robots.status === 200) {
    const v = robotsVerdict(await robots.text(), u.pathname + u.search);
    if (!v.allowed) throw new FetchRefused(`robots.txt of ${u.host} does not allow this path (${v.rule})`);
    if (v.crawlDelay !== null) {
      if (v.crawlDelay > MAX_CRAWL_DELAY_S) throw new FetchRefused(`robots.txt asks for a crawl delay of ${v.crawlDelay} s; download the file by hand instead`);
      delayMs = Math.max(delayMs, v.crawlDelay * 1000);
    }
  } else if (robots.status !== 404 && robots.status !== 410) throw new FetchRefused(`robots.txt of ${u.host} answered ${robots.status}; not fetching without it`);
  await sleep(delayMs);
  const res = await get(url, f);
  if (res.status !== 200) throw new FetchRefused(`${url} answered ${res.status}${res.status >= 300 && res.status < 400 ? " (redirects are not followed: approve the final URL)" : ""}`);
  const cap = opts.maxBytes ?? MAX_BYTES;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > cap) throw new FetchRefused(`the file is larger than ${cap} bytes`);
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}
