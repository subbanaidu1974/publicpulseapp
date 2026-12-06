/**
 * Evaluates the alert rules (server/shared/alerts.ts) against one server's /metrics (S-267). It only prints; nothing is sent anywhere.
 * Usage: tsx scripts/check-alerts.ts [--url http://127.0.0.1:3000/metrics] [--wait 60]          scrape (twice, `wait` seconds apart)
 *        tsx scripts/check-alerts.ts --file metrics.txt [--previous earlier.txt]                evaluate saved scrapes
 * Without an earlier sample, counter rules look at the totals since the process started. Env: METRICS_TOKEN (sent as a bearer token when set).
 * Exit 0 nothing firing, 1 at least one alert firing, 2 the metrics could not be read.
 */
import "dotenv/config";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { evaluateAlerts } from "../server/shared/alerts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function scrape(url: string): Promise<string> {
  const token = process.env.METRICS_TOKEN;
  const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

async function main(): Promise<number> {
  let now: string, earlier: string | null = null;
  const file = arg("file");
  if (file) {
    now = fs.readFileSync(file, "utf8");
    const previous = arg("previous");
    if (previous) earlier = fs.readFileSync(previous, "utf8");
  } else {
    const url = arg("url") ?? "http://127.0.0.1:3000/metrics";
    now = await scrape(url);
    const wait = Number(arg("wait") ?? 0);
    if (wait > 0) { earlier = now; await delay(wait * 1000); now = await scrape(url); }
  }
  const firing = evaluateAlerts(now, earlier);
  if (!firing.length) { console.log("alerts: none firing"); return 0; }
  for (const f of firing) console.log(`alerts: ${f.severity.toUpperCase().padEnd(6)} ${f.id}: ${f.summary} [${f.series}${f.value === null ? "" : " = " + f.value}]`);
  return 1;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error("alerts: could not read the metrics:", (e as Error).message); process.exitCode = 2; });
