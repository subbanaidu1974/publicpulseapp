/**
 * A small RSS 2.0 / Atom reader (S-290). Items without a title, a usable link or a real date are skipped; the article body is never kept.
 * The text is whatever a publisher sends, up to the fetcher's cap, so every scan here moves forward only: no lazy or backtracking pattern that
 * would rescan the rest of the feed for each unclosed tag.
 */
import { isProductionEnv } from "../guards";

export interface FeedItem { title: string; link: string; published: string; snippet: string | null }

const MAX_BLOCKS = 200;
const MAX_LINK = 500; // the same limit as checkUrl, and the width of mhub_news.link on MySQL

const ENT: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
const codePoint = (n: number): string => (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "�");

function unwrapCdata(s: string): string {
  let out = "", from = 0;
  for (;;) {
    const open = s.indexOf("<![CDATA[", from);
    const close = open < 0 ? -1 : s.indexOf("]]>", open + 9);
    if (close < 0) return out + s.slice(from);
    out += s.slice(from, open) + s.slice(open + 9, close);
    from = close + 3;
  }
}

/** Every "<...>" becomes a space; a "<" that is never closed stays as text. */
function stripTags(s: string): string {
  let out = "", from = 0;
  for (;;) {
    const open = s.indexOf("<", from);
    const close = open < 0 ? -1 : s.indexOf(">", open + 1);
    if (close < 0) return out + s.slice(from);
    out += s.slice(from, open) + " ";
    from = close + 1;
  }
}

const decode = (s: string): string => unwrapCdata(s)
  .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (m) => ENT[m] ?? m)
  .replace(/&#(?:[xX]([0-9a-fA-F]+)|(\d+));/g, (_m, hex: string | undefined, dec: string) => codePoint(hex ? parseInt(hex, 16) : Number(dec)));
const plain = (s: string): string => stripTags(decode(s)).replace(/\s+/g, " ").trim();

/**
 * The inner text of the first `<name ...>...</name>` at or after `from`, and where it ends. If the first opening tag is never closed, no later one
 * can be either, so one pass is enough.
 */
function element(s: string, open: RegExp, close: (name: string) => RegExp, from = 0): { name: string; inner: string; end: number } | null {
  open.lastIndex = from;
  const start = open.exec(s);
  if (!start) return null;
  const gt = s.indexOf(">", open.lastIndex);
  if (gt < 0) return null;
  const end = close(start[1]);
  end.lastIndex = gt + 1;
  const stop = end.exec(s);
  return stop ? { name: start[1], inner: s.slice(gt + 1, stop.index), end: end.lastIndex } : null;
}

const closing = (name: string): RegExp => new RegExp(`</${name}>`, "gi");
const tag = (block: string, name: string): string | null => element(block, new RegExp(`<(${name})(?=[\\s>])`, "gi"), closing)?.inner ?? null;

/** The contents of the first MAX_BLOCKS `<item>` or `<entry>` elements. A cut-off last one is left out. */
function itemBlocks(xml: string): string[] {
  const out: string[] = [];
  const names = new Set(["item", "entry"]);
  let from = 0;
  while (out.length < MAX_BLOCKS && names.size) {
    const open = new RegExp(`<(${[...names].join("|")})(?=[\\s>])`, "gi");
    const found = element(xml, open, closing, from);
    if (found) { out.push(found.inner); from = found.end; continue; }
    // nothing complete for the next opening tag: stop looking for that name, but the other one may still follow
    open.lastIndex = from;
    const unclosed = open.exec(xml);
    if (!unclosed) break;
    names.delete(unclosed[1].toLowerCase());
    from = unclosed.index;
  }
  return out;
}

/** Atom: the address is in `<link href="...">`. */
function hrefLink(block: string): string {
  const open = /<link/gi;
  while (open.exec(block)) {
    const gt = block.indexOf(">", open.lastIndex);
    const head = block.slice(open.lastIndex, gt < 0 ? block.length : gt);
    const attr = /\shref=["']/gi;
    let at = -1;
    while (attr.exec(head)) at = open.lastIndex + attr.lastIndex;
    if (at >= 0) {
      const value = /([^"']+)["']/y;
      value.lastIndex = at;
      const m = value.exec(block);
      if (m) return decode(m[1]);
    }
    if (gt < 0) break;
    open.lastIndex = gt + 1;
  }
  return "";
}

export function parseFeed(xml: string, now: Date = new Date()): FeedItem[] {
  const out: FeedItem[] = [];
  for (const b of itemBlocks(xml)) {
    const title = plain(tag(b, "title") ?? "").slice(0, 200);
    let link = plain(tag(b, "link") ?? "") || hrefLink(b);
    const published = new Date(plain(tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? tag(b, "dc:date") ?? ""));
    const snippet = plain(tag(b, "description") ?? tag(b, "summary") ?? "").slice(0, 240) || null;
    if (title.length < 3 || !link) continue;
    try {
      const u = new URL(link);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      if (u.protocol !== "https:" && !(u.protocol === "http:" && local && !isProductionEnv())) continue;
      link = u.toString();
      if (link.length > MAX_LINK) continue;
    } catch { continue; }
    if (Number.isNaN(published.getTime())) continue; // no real date: stamping it "now" would put old or unrelated items on top
    if (published.getTime() > now.getTime() + 86_400_000) continue; // a date far in the future is a broken feed, not news
    out.push({ title, link, published: published.toISOString(), snippet });
  }
  return out;
}
