#!/usr/bin/env node
// Media smoke check of a running server (S-298):  node scripts/media-smoke.mjs <baseUrl>
// Sends GET requests only, with no sign-in, cookie or personal data. Prints how much News, Watch and Live hold, the Telugu share, the stale
// sources and the time and size of each answer. Exit code 1 when a list is empty or an answer fails, 2 when no address was given.
// Right after a start the first read of the feeds may still be running: run it again a few minutes later.

/* global URL, console, process, performance, fetch, AbortSignal, Buffer */
const PREFIX = "/api/v1/civic/media";
const TIMEOUT_MS = 20_000;

let base;
try {
  const u = new URL(process.argv[2] ?? "");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not a web address");
  base = u.origin;
} catch {
  console.error("usage: node scripts/media-smoke.mjs <baseUrl>   (for example https://example.org)");
  process.exit(2);
}

const problems = [];

async function get(path) {
  const started = performance.now();
  try {
    const r = await fetch(base + PREFIX + path, { headers: { accept: "application/json", "user-agent": "media-smoke" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const bytes = Buffer.from(await r.arrayBuffer());
    const cost = `${Math.round(performance.now() - started)} ms, ${(bytes.length / 1024).toFixed(1)} KB`;
    if (!r.ok) { problems.push(`${path}: HTTP ${r.status}`); console.log(`${path}  HTTP ${r.status} (${cost})`); return null; }
    return { json: JSON.parse(bytes.toString("utf8")), cost };
  } catch (e) {
    problems.push(`${path}: ${e.name === "TimeoutError" ? "no answer in time" : e.message}`);
    console.log(`${path}  failed`);
    return null;
  }
}

/** Telugu by the source's language, or by Telugu script when the answer carries no language. */
const isTelugu = (x) => x.lang === "te" || (!x.lang && /[ఀ-౿]/.test(x.title ?? x.name_en ?? ""));

function list(path, answer, key) {
  const items = answer?.json?.[key];
  if (!answer) return;
  if (!Array.isArray(items)) { problems.push(`${path}: no ${key} list in the answer`); return; }
  const share = items.length ? Math.round((100 * items.filter(isTelugu).length) / items.length) : 0;
  console.log(`${path}  ${items.length} ${key}, ${share}% Telugu (${answer.cost})`);
  if (!items.length) problems.push(`${path}: the list is empty`);
}

console.log(`Media smoke check of ${base}`);

const preview = await get("/preview");
if (preview) console.log(`/preview  preview sources are ${preview.json.preview ? "ON" : "off"} (${preview.cost})`);

const news = await get("/news?videos=0");
list("/news?videos=0", news, "items");
if (news) {
  const sources = news.json.sources ?? [];
  const stale = sources.filter((s) => s.stale);
  console.log(`  news sources: ${sources.length}, stale: ${stale.length}${stale.length ? ` (${stale.map((s) => s.name_en).join("; ")})` : ""}`);
  const videos = (news.json.items ?? []).filter((i) => i.youtube).length;
  if (videos) problems.push(`/news?videos=0: ${videos} videos among the headlines`);
}

const watch = await get("/watch");
list("/watch", watch, "items");
if (watch) console.log(`  window: ${watch.json.window_hours} h, last successful read: ${watch.json.updated_at ?? "none"}, feeds not read yet: ${watch.json.sources_pending}`);

list("/live", await get("/live"), "channels");

if (problems.length) {
  console.log(`FAILED\n  ${problems.join("\n  ")}`);
  process.exitCode = 1;
} else console.log("OK");
