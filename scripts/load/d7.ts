/**
 * The agreed load run (decision D7, S-271). The application runs with identity, issues, survey and audit on MySQL; this script sends it
 * 30 mixed requests a second for 10 minutes, with bursts of 300 requests at once, and judges the result:
 *
 *   p95 under 500 ms for reads and under 1.5 s for writes, no 5xx, no connection error or timeout. An intended 429 is counted apart and is not a
 *   failure. A 401 "authentication failed" is a server error in disguise (the session check answers it when the database call fails), so it
 *   counts as a 5xx. The limits are fixed here; do not change them to fit a result.
 *
 *   D7_MYSQL_URL=mysql://root:<password>@127.0.0.1:<port> npm run load:d7                 the full run (about 15 minutes with the set-up)
 *   ... npm run load:d7 -- --smoke                                                          a short run that only shows the script works
 *   ... npm run load:d7 -- --label "what this machine is" --json out.json
 *   ... npm run load:d7 -- --seconds 90 --bursts 3                                          a diagnostic run for profiling; never the D7 result
 *
 * The server is started by scripts/e2e-mysql-server.ts on port D7_PORT (default 3922), which DROPS and makes the databases e2e_<port>_* and the
 * users e2e_<port>_a_*. Localhost only. People come from the test-only seeding route (CIVIC_E2E_SEED=1); everything else is made and used through
 * the real routes, with every rate limit at its default. The load is open: a request is sent at its time whether or not earlier ones have answered.
 *
 * Mix (fixed before the first run): 80 percent reads and 20 percent writes, by weight below.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as client from "../../src/lib/blind";
import { assertLocal, randIp } from "./harness";

export const LIMITS = { readP95Ms: 500, writeP95Ms: 1500, ratePerSecond: 30, seconds: 600, burst: 300, bursts: 5 };

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const smoke = process.argv.includes("--smoke");
const RUN = smoke ? { seconds: 30, persons: 80, issues: 40, bursts: 1 } : { seconds: Number(arg("seconds") ?? LIMITS.seconds), persons: 3000, issues: 2000, bursts: Number(arg("bursts") ?? LIMITS.bursts) };
const kindOfRun = smoke ? "SMOKE RUN (not the D7 load)" : RUN.seconds === LIMITS.seconds && RUN.bursts === LIMITS.bursts ? "D7 run" : "DIAGNOSTIC RUN (not the D7 load)";

type Kind = "read" | "write";
interface Sample { kind: Kind; name: string; phase: "steady" | "burst"; status: number; ms: number; error?: string; code?: string }
interface Person { token: string; phone: string; pin: string; ip: string; answered: Set<string> }

let base = "";
const API = "/api/v1/civic";
const DAY = 86_400_000;
const hex = (n = 4) => crypto.randomBytes(n).toString("hex");
const pick = <T>(a: T[]): T => a[crypto.randomInt(a.length)];
const WORDS = "water road drain light school clinic pipe pole tank canal bus stop bridge ration card pension fever garbage lane wall roof pump motor wire bank shop field crop seed land fence gate tree well culvert footpath signal meter bill leak block noise smell dog cattle".split(" ");
const sentence = () => Array.from({ length: 8 }, () => pick(WORDS) + hex(1)).join(" ");

interface Answer { status: number; body: any; ms: number }
async function call(method: string, p: string, o: { token?: string; ip?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const t0 = performance.now();
  const r = await fetch(base + p, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { "x-forwarded-for": o.ip ?? randIp(), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...o.headers },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await r.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, ms: performance.now() - t0 };
}
/** A set-up request: it must succeed. */
async function must(method: string, p: string, o: Parameters<typeof call>[2] = {}): Promise<any> {
  const r = await call(method, p, o);
  if (r.status >= 300) throw new Error(`set-up: ${method} ${p} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
}
async function inParallel<T>(n: number, width: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n);
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < n) { const i = next++; out[i] = await fn(i); } }));
  return out;
}

// ---------- content ----------
interface World { persons: Person[]; villages: string[]; issues: string[]; surveys: string[]; consultations: string[] }

async function seedPerson(body: Record<string, unknown>): Promise<Person> {
  const j = await must("POST", `${API}/e2e/person`, { body });
  return { token: j.token, phone: j.phone, pin: j.pin, ip: randIp(), answered: new Set() };
}
const role = (r: string, department?: string) => seedPerson({ roles: [{ role: r, ...(department ? { department } : {}) }], label: r });

async function makeSurvey(): Promise<string> {
  const creator = await role("journalist"), now = Date.now(), title = `Water supply ${hex()}`;
  const opt = (en: string, te: string, prefer_not = false) => ({ label_en: en, label_te: te, prefer_not });
  const { id } = await must("POST", `${API}/surveys`, { token: creator.token, body: {
    topic_class: "issue_service", title_en: title, title_te: "తాగునీటి సరఫరా సర్వే " + title.slice(-6), scope: { state: "AP", units: {} },
    opens_at: new Date(now - 60_000).toISOString(), closes_at: new Date(now + 7 * DAY).toISOString(),
    questions: [{ kind: "single", text_en: "How reliable is the drinking water supply in your village?", text_te: "మీ గ్రామంలో తాగునీటి సరఫరా ఎంత నమ్మదగినది?",
      options: [opt("Reliable", "నమ్మదగినది"), opt("Sometimes reliable", "కొన్నిసార్లు నమ్మదగినది"), opt("Not reliable", "నమ్మదగినది కాదు"), opt("Prefer not to say", "చెప్పడానికి ఇష్టపడను", true)] }],
  } });
  await must("POST", `${API}/surveys/${id}/submit`, { token: creator.token, body: {} });
  for (const org of ["TDP", "INC"]) await must("POST", `${API}/surveys/${id}/panel/review`, { token: (await role("survey_panel", org)).token, body: { decision: "approve", notes: "" } });
  await must("POST", `${API}/surveys/${id}/open`, { token: creator.token, body: {} });
  return id;
}
async function makeConsultation(): Promise<string> {
  const officer = await role("officer", `Dept ${hex()}`), title = `Land bill ${hex()}`;
  const { id } = await must("POST", `${API}/consultations`, { token: officer.token, body: {
    title_en: title, title_te: "వ్యవసాయ భూమి బిల్లు సంప్రదింపు " + title.slice(-6), bill_ref: "Draft Land Bill " + title.slice(-6), source_url: "https://prsindia.gov.in/bill/" + hex(),
    scope: { state: "AP", units: {} }, opens_at: new Date(Date.now() - 60_000).toISOString(), closes_at: new Date(Date.now() + 7 * DAY).toISOString(), affected_groups: ["farmers", "tenants"],
    clauses: [
      { original_ref: "Section 4(2)", summary_en: "Farmers must register their land before selling crops to a state buyer.", summary_te: "రైతులు రాష్ట్ర కొనుగోలుదారుకు పంట అమ్మే ముందు తమ భూమిని నమోదు చేయాలి.", audio: [] },
      { original_ref: "Section 9", summary_en: "A tenant may continue to farm the land for five more years.", summary_te: "కౌలుదారు మరో ఐదు సంవత్సరాలు ఆ భూమిని సాగు చేయవచ్చు.", audio: [] },
    ],
  } });
  await must("POST", `${API}/consultations/${id}/submit`, { token: officer.token, body: {} });
  for (let i = 0; i < 2; i++) await must("POST", `${API}/consultations/${id}/panel/review`, { token: (await role("survey_panel", "TDP")).token, body: { decision: "approve", notes: "" } });
  await must("POST", `${API}/consultations/${id}/publish`, { token: officer.token, body: {} });
  return id;
}
const report = (w: World, p: Person) => call("POST", `${API}/issues`, { token: p.token, ip: p.ip, body: { category: pick(["water", "roads"]), village_lgd: pick(w.villages), description_en: sentence() } });

async function buildWorld(): Promise<World> {
  const villages = new Set<string>();
  for (const q of ["Kol", "Bhi", "Anm", "Han", "Kon"]) for (const hit of (await must("GET", `${API}/geo/search?q=${q}`)).results ?? []) if (hit.village?.lgd) villages.add(hit.village.lgd);
  if (!villages.size) throw new Error("set-up: the geography search found no village");
  const w: World = { persons: [], villages: [...villages], issues: [], surveys: [], consultations: [] };
  w.persons = await inParallel(RUN.persons, 10, (i) => seedPerson({ residence_unit: w.villages[i % w.villages.length], backdate_days: 40, label: "load" }));
  for (let i = 0; i < 5; i++) { w.surveys.push(await makeSurvey()); w.consultations.push(await makeConsultation()); }
  const made = await inParallel(RUN.issues, 10, (i) => report(w, w.persons[i % w.persons.length]));
  const refused: Record<string, number> = {};
  for (const r of made) if (r.status === 200 || r.status === 201) w.issues.push(r.body.id); else refused[r.status] = (refused[r.status] ?? 0) + 1;
  if (w.issues.length < RUN.issues / 2) throw new Error("set-up: too few issues were accepted: " + JSON.stringify(refused));
  return w;
}

// ---------- the mix ----------
type Op = (w: World, record: (kind: Kind, name: string, r: Answer) => void) => Promise<void>;
const one = (kind: Kind, name: string, fn: (w: World) => Promise<Answer>): Op => async (w, record) => record(kind, name, await fn(w));
const asPerson = (w: World, p: string) => { const u = pick(w.persons); return call("GET", p, { token: u.token, ip: u.ip }); };

/** A person answers a survey as the app does: two writes (the credential, then the anonymous answer) and two reads before them. */
const answerSurvey: Op = async (w, record) => {
  let person = pick(w.persons), survey = pick(w.surveys);
  for (let i = 0; i < 20 && person.answered.has(survey); i++) { person = pick(w.persons); survey = pick(w.surveys); }
  person.answered.add(survey);
  const c = `${API}/surveys/${survey}`;
  const eligibility = await call("GET", `${c}/credential/eligibility`, { token: person.token, ip: person.ip });
  record("read", "survey eligibility", eligibility);
  if (eligibility.status !== 200) return;
  const keyRes = await call("GET", `${c}/credential/key?class=${eligibility.body.key_class ?? "T1"}`);
  record("read", "survey key", keyRes);
  if (keyRes.status !== 200) return;
  const key = client.keyFromJwk(keyRes.body.key);
  const state = await client.blind(key);
  const asked = await call("POST", `${c}/credential/request`, { token: person.token, ip: person.ip, body: { blinded: state.blindedB64, nonce: hex(16), key_class: eligibility.body.key_class ?? "T1" } });
  record("write", "survey credential", asked);
  if (asked.status !== 200) return;
  const signature = await client.finalize(key, state, asked.body.blind_signature);
  const detail = await call("GET", c);
  record("read", "survey detail", detail);
  const question = detail.body?.questions?.[0];
  record("write", "survey respond", await call("POST", `${c}/respond`, { body: {
    prefix: state.prefixB64, token: state.tokenB64, signature, strata: { age_band: "35-44", gender: "M", mandal: "NA" },
    answers: { [question?.id]: question?.options?.[0]?.id },
  } }));
};

const READS: [number, Op][] = [
  [14, one("read", "issue list", () => call("GET", `${API}/issues`))],
  [14, one("read", "issue page", (w) => call("GET", `${API}/issues/${pick(w.issues)}`))],
  [4, one("read", "issue feed", () => call("GET", `${API}/issues/feed`))],
  [10, one("read", "me", (w) => asPerson(w, `${API}/identity/me`))],
  [5, one("read", "my issues", (w) => asPerson(w, `${API}/issues/mine`))],
  [8, one("read", "survey list", () => call("GET", `${API}/surveys`))],
  [5, one("read", "survey detail", (w) => call("GET", `${API}/surveys/${pick(w.surveys)}`))],
  [3, one("read", "survey registry log", () => call("GET", `${API}/surveys/registry/log`))],
  [8, one("read", "consultation list", () => call("GET", `${API}/consultations`))],
  [6, one("read", "consultation", (w) => call("GET", `${API}/consultations/${pick(w.consultations)}`))],
  [3, one("read", "consultation log", (w) => call("GET", `${API}/consultations/${pick(w.consultations)}/log`))],
  [4, one("read", "geo search", () => call("GET", `${API}/geo/search?q=${pick(["Kol", "Bhi", "Anm"])}`))],
  [3, one("read", "media news", () => call("GET", `${API}/media/news`))],
];
const WRITES: [number, Op][] = [
  [5, one("write", "report issue", (w) => report(w, pick(w.persons)))],
  [6, one("write", "me too", (w) => { const u = pick(w.persons); return call("POST", `${API}/issues/${pick(w.issues)}/me-too`, { token: u.token, ip: u.ip, body: {} }); })],
  [5, one("write", "consultation feedback", (w) => { const u = pick(w.persons); return call("POST", `${API}/consultations/${pick(w.consultations)}/feedback`, { token: u.token, ip: u.ip, body: { clause: 1 + crypto.randomInt(2), stance: pick(["support", "oppose"]), public_ok: false } }); })],
  [3, answerSurvey],
  [1, one("write", "sign in", (w) => { const u = pick(w.persons); return call("POST", `${API}/identity/login`, { ip: u.ip, body: { phone: "+91" + u.phone, pin: u.pin } }); })],
];
const weighted = (list: [number, Op][]): Op => { let n = crypto.randomInt(list.reduce((s, [x]) => s + x, 0)); for (const [x, op] of list) if ((n -= x) < 0) return op; return list[0][1]; };
const nextOp = () => (Math.random() < 0.8 ? weighted(READS) : weighted(WRITES));

const cpuTimes = () => os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }), { idle: 0, all: 0 });

async function run(w: World): Promise<{ samples: Sample[]; lateMs: number; hostCpu: { average: number; max: number } }> {
  const busy: number[] = [];
  let last = cpuTimes();
  const meter = setInterval(() => { const now = cpuTimes(); busy.push(Math.round(100 * (1 - (now.idle - last.idle) / Math.max(1, now.all - last.all)))); last = now; }, 10_000);
  const samples: Sample[] = [];
  const flying = new Set<Promise<void>>();
  const start = (phase: Sample["phase"]) => {
    const op = nextOp();
    let lastKind: Kind = "read";
    const p: Promise<void> = op(w, (kind, name, r) => { lastKind = kind; samples.push({ kind, name, phase, status: r.status, ms: r.ms, code: r.status >= 400 ? String(r.body?.code ?? r.body?.error ?? "").slice(0, 60) : undefined }); })
      .catch((e) => { samples.push({ kind: lastKind, name: "no answer", phase, status: 0, ms: 30_000, error: String((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message).slice(0, 80) }); })
      .finally(() => flying.delete(p));
    flying.add(p);
  };
  const total = RUN.seconds * LIMITS.ratePerSecond, t0 = Date.now();
  const burstAt = Array.from({ length: RUN.bursts }, (_, i) => Math.round(((i + 0.5) * RUN.seconds * 1000) / RUN.bursts));
  let sent = 0, lateMs = 0;
  while (sent < total) {
    const now = Date.now() - t0;
    while (burstAt.length && now >= burstAt[0]) { burstAt.shift(); for (let i = 0; i < LIMITS.burst; i++) start("burst"); }
    for (; sent < total && (sent * 1000) / LIMITS.ratePerSecond <= now; sent++) { lateMs = Math.max(lateMs, now - (sent * 1000) / LIMITS.ratePerSecond); start("steady"); }
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all(flying);
  clearInterval(meter);
  return { samples, lateMs, hostCpu: { average: Math.round(busy.reduce((a, b) => a + b, 0) / Math.max(1, busy.length)), max: Math.max(0, ...busy) } };
}

// ---------- the verdict ----------
const pct = (sorted: number[], q: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]) : 0);
export function summarise(samples: Sample[]) {
  const rows = [];
  for (const phase of ["steady", "burst"] as const) for (const kind of ["read", "write"] as const) {
    const all = samples.filter((s) => s.phase === phase && s.kind === kind);
    const measured = all.filter((s) => s.status !== 429).map((s) => s.ms).sort((a, b) => a - b); // a refusal by a limiter is not a served request
    const limit = kind === "read" ? LIMITS.readP95Ms : LIMITS.writeP95Ms;
    const fiveXX = all.filter((s) => s.status >= 500 || (s.status === 401 && s.code === "authentication failed")).length, noAnswer = all.filter((s) => s.status === 0).length;
    const p95 = pct(measured, 0.95);
    rows.push({ phase, kind, requests: all.length, p50: pct(measured, 0.5), p95, p99: pct(measured, 0.99), max: pct(measured, 1), limit, fiveXX, noAnswer,
      refused429: all.filter((s) => s.status === 429).length, other4xx: all.filter((s) => s.status >= 400 && s.status < 500 && s.status !== 429).length,
      pass: measured.length > 0 && p95 < limit && fiveXX === 0 && noAnswer === 0 });
  }
  const count = (list: Sample[], key: (s: Sample) => string) => list.reduce<Record<string, number>>((m, s) => { const k = key(s); m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const byName = Object.entries(count(samples, (s) => s.name)).map(([name, n]) => { const ms = samples.filter((s) => s.name === name).map((s) => s.ms).sort((a, b) => a - b); return { name, n, p50: pct(ms, 0.5), p95: pct(ms, 0.95) }; });
  return { rows, byName, failures: count(samples.filter((s) => s.status >= 400 || s.status === 0), (s) => `${s.name} ${s.status} ${s.code ?? s.error ?? ""}`), pass: rows.every((r) => r.pass) };
}

async function main(): Promise<void> {
  const mysql = process.env.D7_MYSQL_URL;
  if (!mysql) throw new Error("D7_MYSQL_URL is not set (an account that may create databases and users, on this machine)");
  assertLocal(mysql);
  const port = Number(process.env.D7_PORT) || 3922;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-d7-"));
  const server = spawn(process.execPath, ["--import", "tsx", "scripts/e2e-mysql-server.ts"], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, E2E_MYSQL_URL: mysql, PORT: String(port), NODE_ENV: "staging", SERVE_BUILT: "1", CIVIC_DB: path.join(dir, "civic.db"), CIVIC_MEDIA_DIR: path.join(dir, "media"),
      CIVIC_ALLOW_DEMO: "1", CIVIC_E2E_SEED: "1", CIVIC_EXPOSE_DEV_OTP: "", TRUST_PROXY: "1", CIVIC_SHARED_DB: "", CIVIC_SHARED_DB_URL: "" },
  });
  const log = fs.createWriteStream(path.join(dir, "server.log"));
  server.stdout.pipe(log); server.stderr.pipe(log);
  base = `http://127.0.0.1:${port}`;
  try {
    for (const deadline = Date.now() + 180_000; ; ) {
      if (server.exitCode !== null) throw new Error("the server stopped early; see " + path.join(dir, "server.log"));
      try { if ((await fetch(base + "/healthz")).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error("the server did not start; see " + path.join(dir, "server.log"));
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(`server up on ${base}, log ${path.join(dir, "server.log")}; making the content`);
    const w = await buildWorld();
    console.log(`${w.persons.length} people, ${w.issues.length} issues, ${w.surveys.length} surveys, ${w.consultations.length} consultations, ${w.villages.length} villages; load starts ${new Date().toISOString()}`);
    const startedAt = new Date().toISOString();
    const { samples, lateMs, hostCpu } = await run(w);
    const s = summarise(samples);
    const cpus = os.cpus();
    const result = { kind: kindOfRun, label: arg("label") ?? "unlabelled: say what machine this was", startedAt, finishedAt: new Date().toISOString(), smoke, node: process.version,
      machine: `${os.platform()} ${os.release()}, ${cpus[0].model.trim()} x ${cpus.length}, ${Math.round(os.totalmem() / 2 ** 30)} GiB`,
      load: { ...LIMITS, seconds: RUN.seconds, bursts: RUN.bursts, persons: w.persons.length, issues: w.issues.length }, sentLateByAtMostMs: Math.round(lateMs), hostCpu, ...s };
    console.log(`\n${kindOfRun}: ${result.label}\n${result.machine}; the sender was at most ${result.sentLateByAtMostMs} ms late; host CPU ${hostCpu.average}% on average, ${hostCpu.max}% at most`);
    for (const r of s.rows) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.phase} ${r.kind}s: ${r.requests} requests, p50 ${r.p50} ms, p95 ${r.p95} ms (limit ${r.limit}), p99 ${r.p99} ms, max ${r.max} ms, 5xx ${r.fiveXX}, no answer ${r.noAnswer}, 429 ${r.refused429}, other 4xx ${r.other4xx}`);
    console.log("by request (p50 / p95 ms):");
    for (const b of s.byName.sort((a, b) => b.p95 - a.p95)) console.log(`  ${b.name}: ${b.n}, ${b.p50} / ${b.p95}`);
    console.log("answers of 400 and above:", JSON.stringify(s.failures, null, 1));
    console.log(s.pass ? "RESULT: PASS" : "RESULT: MISS");
    const out = arg("json");
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
    process.exitCode = s.pass ? 0 : 1;
  } finally {
    server.kill();
    await new Promise((r) => { server.once("exit", r); setTimeout(r, 5000); });
  }
}

main().catch((e) => { console.error((e as Error).message.replace(/\/\/[^@/\s]*@/g, "//***@")); process.exit(2); });
