/** S-290: the feed reader, on fixtures only. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFeed } from "../../server/civic/mediahub/feedParser";

const NOW = new Date("2026-11-26T10:00:00Z");
const DATE = "Wed, 25 Nov 2026 08:00:00 GMT";
const item = (title: string, link = "https://daily.example.net/a", date = DATE, extra = "") => `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate>${extra}</item>`;
const rss = (...items: string[]) => `<?xml version="1.0"?><rss><channel><title>Daily</title>${items.join("")}</channel></rss>`;
const titles = (xml: string) => parseFeed(xml, NOW).map((i) => i.title);

afterEach(() => { vi.unstubAllEnvs(); });

describe("@E2E-454 the feed reader", () => {
  it("skips a link too long for the MySQL column, and keeps one that just fits", () => {
    const at = (n: number) => "https://daily.example.net/" + "a".repeat(n - "https://daily.example.net/".length);
    expect(titles(rss(item("Fits", at(500)), item("Too long", at(501))))).toEqual(["Fits"]);
  });

  it("reads RSS with CDATA, markup and entities, and trims the snippet", () => {
    const [one] = parseFeed(rss(item("<![CDATA[ Water &amp; roads <b>today</b> ]]>", "https://daily.example.net/a?x=1&amp;y=2", DATE, `<description>&lt;p&gt;Long body&lt;/p&gt; &amp; ${"more ".repeat(80)}</description>`)), NOW);
    expect(one).toMatchObject({ title: "Water & roads today", link: "https://daily.example.net/a?x=1&y=2", published: "2026-11-25T08:00:00.000Z" });
    expect(one.snippet).toHaveLength(240);
    expect(one.snippet!.startsWith("Long body & more")).toBe(true);
  });

  it("reads Atom links from href, dc:date, upper-case tags and tags with attributes", () => {
    const atom = `<feed><entry xml:lang="te"><title type="html">Atom story</title><link rel="alternate" href='https://daily.example.net/atom?a=1&amp;b=2'/><updated>2026-11-25T09:00:00Z</updated><summary>Short</summary></entry></feed>`;
    expect(parseFeed(atom, NOW)).toEqual([{ title: "Atom story", link: "https://daily.example.net/atom?a=1&b=2", published: "2026-11-25T09:00:00.000Z", snippet: "Short" }]);
    const odd = `<ITEM><TITLE>Upper case</TITLE><LINK>https://daily.example.net/u</LINK><dc:date>2026-11-25T09:00:00Z</dc:date></ITEM><items><title>Not an item</title></items>`;
    expect(titles(odd)).toEqual(["Upper case"]);
  });

  it("keeps a Shorts or watch address as it is", () => {
    const links = parseFeed(rss(item("A short clip", "https://www.youtube.com/shorts/abcdefghijk"), item("A long clip", "https://www.youtube.com/watch?v=abcdefghijk")), NOW).map((i) => i.link);
    expect(links).toEqual(["https://www.youtube.com/shorts/abcdefghijk", "https://www.youtube.com/watch?v=abcdefghijk"]);
  });

  it("drops an item without a real date, or dated more than a day ahead", () => {
    const xml = rss(
      "<item><title>No date at all</title><link>https://daily.example.net/n</link></item>",
      item("Nonsense date", "https://daily.example.net/x", "yesterday evening"),
      item("Far future", "https://daily.example.net/f", "Mon, 01 Jan 2040 08:00:00 GMT"),
      item("Later today", "https://daily.example.net/t", "2026-11-27T09:00:00Z"),
    );
    expect(titles(xml)).toEqual(["Later today"]);
  });

  it("skips short titles, missing links, other schemes, and plain http away from this machine", () => {
    const xml = rss(item("ab"), item("No link", ""), item("Broken link", "not a link"), item("Script link", "javascript:alert(1)"), item("Plain http", "http://daily.example.net/a"), item("Local http", "http://127.0.0.1:8080/a"));
    expect(titles(xml)).toEqual(["Local http"]);
    vi.stubEnv("CIVIC_ENV", "production");
    expect(titles(xml)).toEqual([]);
  });

  it("a cut-off feed still gives its complete items", () => {
    const whole = rss(item("First one"), item("Second one"), item("Third one"));
    const cut = whole.slice(0, whole.indexOf("Third one") + 20);
    expect(titles(cut)).toEqual(["First one", "Second one"]);
    expect(titles("<item><title>Never closed</title>")).toEqual([]);
    expect(titles("<item ")).toEqual([]);
  });

  it("an unclosed <item> does not hide complete <entry> elements after it", () => {
    expect(titles(`<item><entry><title>Entry after</title><link>https://daily.example.net/e</link><updated>2026-11-25T09:00:00Z</updated></entry>`)).toEqual(["Entry after"]);
  });

  it("reads at most 200 items", () => {
    expect(parseFeed(rss(...Array.from({ length: 250 }, (_, i) => item(`Story ${i}`))), NOW)).toHaveLength(200);
  });

  it("decodes decimal and hexadecimal entities and never throws on a bad code point", () => {
    expect(titles(rss(item("&#x0C24;&#x0C46;&#3122;&#x41; &#X1F600;")))).toEqual(["తెలA \u{1F600}"]);
    expect(titles(rss(item("bad &#99999999; &#x110000; &#xD800; &#0; &#" + "9".repeat(400) + "; end")))).toEqual(["bad � � � � � end"]);
  });

  it.each([
    ["unclosed <item> tags", "<item>"],
    ["unclosed <entry> tags", "<entry a>"],
    ["opening tags with no end bracket", "<item "],
  ])("2 MB of %s finishes quickly", (_name, piece) => {
    const xml = piece.repeat(Math.ceil(2_000_000 / piece.length));
    const t = performance.now();
    expect(parseFeed(xml, NOW)).toEqual([]);
    expect(parseFeed(xml + ">", NOW)).toEqual([]);
    expect(performance.now() - t).toBeLessThan(2000);
  });

  it.each(["<title>", "<title ", "<link ", "<link href=", "<![CDATA[", "<", "<description><", "&#", " \n"])("one 2 MB item full of %j finishes quickly", (piece) => {
    const filler = piece.repeat(Math.ceil(2_000_000 / piece.length));
    const t = performance.now();
    parseFeed(`<item>${filler}</item>`, NOW);
    parseFeed(`<item><title>${filler}</title><link>${filler}</link><description>${filler}</description></item>`, NOW);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
