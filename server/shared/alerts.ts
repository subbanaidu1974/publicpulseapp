/**
 * Alert rules as data, evaluated against the /metrics text of ONE server (S-267). scripts/check-alerts.ts runs them; nothing is sent anywhere:
 * delivery to a person needs a monitoring system and a channel that do not exist yet. Thresholds are proposals until the owner agrees numbers.
 */

export type Labels = Record<string, string>;
export interface Sample { name: string; labels: Labels; value: number }
export interface Selector { metric: string; labels?: Labels }

interface RuleBase { id: string; severity: "page" | "ticket"; summary: string }
export type AlertRule = RuleBase & (
  /** every matching series is compared on its own; `absentFires` treats a missing metric as a firing alert */
  | { kind: "value"; select: Selector; op: ">" | "<" | "=="; threshold: number; absentFires?: boolean }
  /** growth of a counter, summed over matching series, since the earlier sample (without one: since the process started) */
  | { kind: "increase"; select: Selector; over: number }
  /** growth of one counter as a share of another; `complement` alerts on the part NOT counted (requests slower than a bucket) */
  | { kind: "ratio"; part: Selector; whole: Selector; over: number; minWhole: number; complement?: boolean }
);

export const ALERT_RULES: AlertRule[] = [
  { id: "not-ready", severity: "page", summary: "/readyz would answer 503", kind: "value", select: { metric: "pulse_ready" }, op: "==", threshold: 0, absentFires: true },
  { id: "check-failing", severity: "ticket", summary: "a readiness check is failing (includes checks that do not make the server unready)", kind: "value", select: { metric: "pulse_ready_check" }, op: "==", threshold: 0 },
  { id: "audit-chain", severity: "page", summary: "audit chain verification failed", kind: "value", select: { metric: "pulse_audit_chain_alarm" }, op: ">", threshold: 0 },
  { id: "job-failing", severity: "ticket", summary: "the last run of a background job failed", kind: "value", select: { metric: "pulse_job_last_ok" }, op: "==", threshold: 0 },
  { id: "server-errors", severity: "page", summary: "more than 5% of requests answered 5xx", kind: "ratio", part: { metric: "pulse_http_requests_total", labels: { status: "5xx" } }, whole: { metric: "pulse_http_requests_total" }, over: 0.05, minWhole: 20 },
  { id: "slow-requests", severity: "ticket", summary: "more than 5% of requests took over 1 second", kind: "ratio", part: { metric: "pulse_http_request_duration_seconds_bucket", labels: { le: "1" } }, whole: { metric: "pulse_http_request_duration_seconds_count" }, over: 0.05, minWhole: 100, complement: true },
  { id: "slow-queries", severity: "ticket", summary: "more than 20 slow database calls", kind: "increase", select: { metric: "pulse_db_slow_queries_total" }, over: 20 },
  { id: "shared-limit-fallback", severity: "ticket", summary: "requests were limited per server because the shared store did not answer", kind: "increase", select: { metric: "pulse_shared_rate_fallbacks_total" }, over: 0 },
];

const LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+\d+)?$/;
const LABEL = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

export function parseMetrics(text: string): Sample[] {
  const out: Sample[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const labels: Labels = {};
    for (const l of (m[2] ?? "").matchAll(LABEL)) labels[l[1]] = l[2];
    const value = Number(m[3]);
    if (Number.isFinite(value)) out.push({ name: m[1], labels, value });
  }
  return out;
}

const matching = (all: Sample[], s: Selector): Sample[] => all.filter((x) => x.name === s.metric && Object.entries(s.labels ?? {}).every(([k, v]) => x.labels[k] === v));
const seriesOf = (s: Sample): string => s.name + (Object.keys(s.labels).length ? "{" + Object.entries(s.labels).map(([k, v]) => `${k}="${v}"`).join(",") + "}" : "");

/** Counter growth. A series that went down means the process restarted: then the whole new value is the growth. */
function growth(now: Sample[], before: Sample[] | null, s: Selector): number {
  const old = new Map((before ? matching(before, s) : []).map((x) => [seriesOf(x), x.value]));
  return matching(now, s).reduce((sum, x) => { const was = old.get(seriesOf(x)) ?? 0; return sum + (x.value >= was ? x.value - was : x.value); }, 0);
}

export interface Firing { id: string; severity: AlertRule["severity"]; summary: string; series: string; value: number | null }

export function evaluateAlerts(text: string, earlier: string | null = null, rules: AlertRule[] = ALERT_RULES): Firing[] {
  const now = parseMetrics(text), before = earlier === null ? null : parseMetrics(earlier);
  const out: Firing[] = [];
  for (const r of rules) {
    const fire = (series: string, value: number | null) => out.push({ id: r.id, severity: r.severity, summary: r.summary, series, value });
    if (r.kind === "value") {
      const found = matching(now, r.select);
      if (!found.length && r.absentFires) fire(r.select.metric + " (absent)", null);
      for (const x of found) if (r.op === ">" ? x.value > r.threshold : r.op === "<" ? x.value < r.threshold : x.value === r.threshold) fire(seriesOf(x), x.value);
    } else if (r.kind === "increase") {
      const g = growth(now, before, r.select);
      if (g > r.over) fire(r.select.metric, g);
    } else {
      const whole = growth(now, before, r.whole);
      if (whole < r.minWhole || whole <= 0) continue;
      const part = growth(now, before, r.part);
      const share = (r.complement ? whole - part : part) / whole;
      if (share > r.over) fire(r.part.metric, Math.round(share * 10_000) / 10_000);
    }
  }
  return out;
}
