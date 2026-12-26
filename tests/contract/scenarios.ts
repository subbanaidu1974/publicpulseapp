/**
 * Real requests whose answers give the contract its shapes (S-247). Every request goes over HTTP to the whole application on a test database
 * filled with invented data, count-day snapshots made by the SYNTHETIC fixture source, and the history store built from the committed datasets.
 * Add a request here to give an operation a shape, then record: `RECORD_SHAPES=1 npx vitest run tests/contract/shapes.test.ts`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { ingestOnce } from "../../pipeline/countday/ingest";
import { FixtureSource } from "../../pipeline/countday/sources";
import { AUTHZ, devOnly, parseLabel } from "../../server/authz/table";
import { createSessionAsync, migrate, resetDbForTests } from "../../server/civic/core";
import type { RoleName } from "../../server/civic/core";
import type { Shapes } from "../../scripts/route-inventory-lib";
import { derive, merge } from "../../server/http/schema";
import { signerFromKeys } from "../../server/countday/signer";
import { loadLinks } from "../../server/countday/links";
import { buildHistory } from "../../server/history/store";
import { codeHeaders, mkAdmin } from "../civic/notify/helpers";
import { adminJourney, assistedJourney, broadcastJourney, householdWritesJourney, identityJourney, mediaStoreJourney, moderationJourney, notifyWritesJourney, operationsJourney, staffJourney } from "./journeys";
import { consultationJourney, filesJourney, householdJourney, notifyJourney, publicRequestsJourney, surveyJourney } from "./seeds";
import { concrete, listen, setProbeEnv } from "../authz/probe";
import { buildWorld, holder, inputsFor, VILLAGE, type World } from "../authz/world";

export interface Sample { key: string; status: number; type: string; body: unknown; request?: unknown; url: string; signedIn: boolean; cache: string | null; etag: string | null; modified: string | null }
/** Looks at the application while it is still up, after every request has been made (S-268 asks the cacheable ones again). */
export type Inspect = (base: string, samples: Sample[]) => Promise<void>;
export interface Run { samples: Sample[]; unanswered: Map<string, string> }

const ENV = ["CIVIC_SURVEY_MIN_ACCOUNT_DAYS", "CIVIC_MEDIA_DIR", "PHOTO_SUBMISSIONS_DIR", "SURVEY_PUBLISH_DELAY_HOURS", "CIVIC_E2E_SEED", "CIVIC_DEMO_PERSONAS", "ASSISTED_ENABLED", "ASSISTED_SUNSET_DATE", "CIVIC_IVR_WEBHOOK_SECRET", "CIVIC_TOTP_WINDOW", "HISTORY_DB", "COUNTDAY_DIR", "CIVIC_EXPOSE_DEV_OTP", "CIVIC_EXPOSE_DEV_MAIL", "CIVIC_OTP_IP_LIMIT", "CIVIC_OTP_NET_LIMIT", "MEDIA_UPLOADS_ENABLED", "MEDIA_STORE_DIR", "MEDIA_VIDEO_SERVING"];

/** "GET /api/v1/civic/media/news" -> "GET /civic/media/news", parameters written {name}. */
export const contractKey = (key: string): string => key.replace(" /api/v1", " ").replace(/ {2}/, " ").replace(/:([A-Za-z_]\w*)(\([^)]*\))?/g, "{$1}");

export function shapesFrom(samples: Sample[]): Shapes {
  const out: Shapes = {};
  for (const s of samples) {
    const shape = (out[s.key] ??= { responses: {} });
    const r = (shape.responses[String(s.status)] ??= {});
    if (!s.type) r.none = true;
    else if (s.body === undefined) r.content = s.type;
    else r.schema = merge(r.schema ?? {}, derive(s.body));
    if (s.request !== undefined) shape.request = merge(shape.request ?? {}, derive(s.request));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export async function runScenarios(inspect?: Inspect): Promise<Run> {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-"));
  let server: Server | undefined;
  try {
    setProbeEnv();
    process.env.HISTORY_DB = path.join(tmp, "history.db");
    process.env.COUNTDAY_DIR = path.join(tmp, "countday");
    process.env.CIVIC_MEDIA_DIR = path.join(tmp, "media");
    process.env.MEDIA_STORE_DIR = path.join(tmp, "media-store"); // the object store of server/media (uploads are switched on by setProbeEnv)
    process.env.PHOTO_SUBMISSIONS_DIR = path.join(tmp, "photo-submissions");
    process.env.CIVIC_SURVEY_MIN_ACCOUNT_DAYS = "0";
    process.env.SURVEY_PUBLISH_DELAY_HOURS = "0"; // so a closed survey and consultation have figures to read within one run
    process.env.CIVIC_EXPOSE_DEV_OTP = "1";
    process.env.CIVIC_EXPOSE_DEV_MAIL = "1";
    process.env.CIVIC_OTP_IP_LIMIT = "1000"; // every journey calls from 127.0.0.1; the limits themselves are tested elsewhere
    process.env.CIVIC_OTP_NET_LIMIT = "1000";
    buildHistory({ dbPath: process.env.HISTORY_DB });
    resetDbForTests(); migrate();
    const source = new FixtureSource({ state: "AP", acCount: 6, step: 2 });
    for (let i = 0; i < 3; i++) { await ingestOnce({ dir: process.env.COUNTDAY_DIR, state: "AP", source, signer: signerFromKeys(), now: new Date(Date.UTC(2099, 4, 4, 8, i * 10)), config: { links: loadLinks("AP") } }); source.advance(); }
    const listening = await listen();
    server = listening.server;
    const run = await record(listening.base, await buildWorld(listening.base));
    await inspect?.(listening.base, run.samples);
    return run;
  } finally {
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

interface Ask { params?: Record<string, string>; query?: string; token?: string; body?: unknown; headers?: Record<string, string>; raw?: { type: string; bytes: Buffer } }

export type Asker = Ask_;

async function record(base: string, world: World): Promise<Run> {
  const samples: Sample[] = [];
  const unanswered = new Map<string, string>();

  /** One request. A success is kept as a sample; anything else is remembered as the reason the operation has no shape (yet). */
  const ask: Ask_ = Object.assign(async (key: string, o: Ask = {}) => {
    const [method, route] = key.split(" ");
    if (!AUTHZ.has(key)) throw new Error("no such route: " + key);
    const i = inputsFor(key, world);
    const url = concrete(route, { ...i.params, ...o.params }) + (o.query ? "?" + o.query : "");
    const verb = method === "ALL" ? "GET" : method;
    const body = verb === "GET" || o.raw ? undefined : (o.body ?? i.body ?? {});
    const r = await fetch(base + url, {
      method: verb, redirect: "manual",
      headers: { ...(o.raw ? { "content-type": o.raw.type } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(o.token ? { authorization: "Bearer " + o.token } : {}), ...o.headers },
      body: o.raw ? new Uint8Array(o.raw.bytes) : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    const type = (r.headers.get("content-type") ?? "").split(";")[0].trim();
    let json: unknown;
    if (/json$/.test(type)) { try { json = JSON.parse(text); } catch { /* leave undefined */ } }
    if (r.status >= 200 && r.status < 300) samples.push({ key: contractKey(key), status: r.status, type: text.length ? type : "", body: text.length ? (json ?? null) : undefined, request: body !== undefined && o.body !== undefined ? o.body : undefined, url, signedIn: !!o.token, cache: r.headers.get("cache-control"), etag: r.headers.get("etag"), modified: r.headers.get("last-modified") });
    else unanswered.set(contractKey(key), `${r.status} ${text.slice(0, 120)}`);
    return { status: r.status, json: (json ?? {}) as Record<string, any>, text };
  }, { base });

  const member = await holder();
  const admin = await mkAdmin();
  const tokenFor = async (key: string): Promise<string | undefined> => {
    const l = parseLabel(AUTHZ.get(key)!.auth);
    if (l.kind === "public" || l.kind === "webhook") return undefined;
    if (l.kind === "member") return member.token;
    if (l.kind === "role") return (await holder(l.roles[0] as RoleName)).token;
    return admin.token;
  };
  const get = async (route: string, o: Ask = {}) => ask(`GET /api/v1${route}`, { token: await tokenFor(`GET /api/v1${route}`), ...o });

  await seedAndWrite(ask, { member, admin, world });
  await consultationJourney(ask);
  await surveyJourney(ask);
  await householdJourney(ask);
  await notifyJourney(ask);
  await filesJourney(ask, world.issueId);
  await publicRequestsJourney(ask);
  await identityJourney(ask);
  await householdWritesJourney(ask);
  await moderationJourney(ask);
  await adminJourney(ask);
  await broadcastJourney(ask);
  await notifyWritesJourney(ask);
  await assistedJourney(ask);
  await staffJourney(ask);
  await operationsJourney(ask, process.env.COUNTDAY_DIR!);
  await mediaStoreJourney(ask);

  /* ---- reads that need a query or a real id ---- */
  const found = await get("/contestants", { query: "q=reddy" });
  const contestant = String((found.json.results ?? found.json.contestants ?? found.json.items ?? [])[0]?.id ?? "x");
  await get("/contestants/:id", { params: { id: contestant } });
  await get("/analytics/candidates/:state", { query: "q=reddy" });
  await get("/analytics/panchayat/:state/constituency/:acNo", { params: { state: "TG", acNo: "1" } });
  await get("/election-window", { query: "state=AP" });
  await get("/elections", { query: "state=AP" });
  await get("/elections", { query: "state=TG&year=2023" });
  await get("/elections/:state/swing", { query: "from=2019&to=2024" });
  await get("/elections/:state/summary", { query: "year=2024" });
  await get("/geo/:state/search", { query: "q=tenali" });
  await get("/geo/:state/places.json");
  const districts = await get("/geo/:state/units", { query: "level=district" });
  const district = String(JSON.stringify(districts.json).match(/"(?:code|lgd)":"?(\d{2,6})/)?.[1] ?? "1");
  await get("/geo/:state/places/:level/:code", { params: { level: "district", code: district } });
  const units = await get("/geo/:state/units", { query: "level=mandal" });
  const mandal = String(JSON.stringify(units.json).match(/"(?:code|lgd|mandalCode)":"?(\d{3,6})/)?.[1] ?? "4900");
  await get("/geo/:state/village-polygons", { query: "mandal=" + mandal });
  await get("/members/:state/:type/:acNo", { params: { type: "assembly" } });
  await get("/parties/:code", { params: { code: "TDP" } });
  await get("/history/party/:id/seats-over-time", { params: { id: "TDP" } });
  const photos = await get("/photos/index.json");
  const photo = JSON.stringify(photos.json).match(/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)/)?.[0];
  if (photo) await get("/photos/:file", { params: { file: photo } });
  await get("/countday/:state/ac/:acNo", { params: { acNo: "1" } });
  await get("/countday/:state/snapshots/:seq", { params: { seq: "1" } });
  await get("/civic/geo/search", { query: "q=Kollur" });
  await get("/civic/geo/units/:lgd", { params: { lgd: VILLAGE } });
  await get("/civic/geo/village/:lgd/constituency", { params: { lgd: VILLAGE } });
  await get("/civic/households/notices/:purpose", { params: { purpose: "signup" } });
  await get("/civic/issues/:id", { params: { id: world.issueId } });
  await get("/civic/issues/metrics", { query: "unit=" + VILLAGE });
  await get("/civic/notify/admin/people", { query: "q=probe" });
  await get("/civic/surveys/quota", { query: "topic_class=issue_service" });

  /* ---- every other GET, as the least privileged caller its label allows ---- */
  const done = new Set(samples.map((s) => s.key));
  for (const key of AUTHZ.keys()) {
    const [method, route] = key.split(" ");
    if (method !== "GET" || !route.startsWith("/api/v1/") || devOnly(route) || done.has(contractKey(key))) continue;
    await ask(key, { token: await tokenFor(key) });
  }
  for (const k of samples.map((s) => s.key)) unanswered.delete(k);
  return { samples, unanswered };
}

type Ask_ = ((key: string, o?: Ask) => Promise<{ status: number; json: Record<string, any>; text: string }>) & { base: string };

/** Writes made the way a client makes them: they fill the lists the reads show, and give the write operations their shapes. */
async function seedAndWrite(ask: Ask_, who: { member: { id: string; token: string }; admin: Awaited<ReturnType<typeof mkAdmin>>; world: World }) {
  const { member, admin, world } = who;
  const second = await mkAdmin();
  const C = "/api/v1/civic";
  const as = (token: string, body?: unknown, extra: Ask = {}): Ask => ({ token, body, ...(body === undefined ? {} : { headers: codeHeaders(token) }), ...extra });

  /* media hub: a source, switched on by a second admin; a pasted video; a click and a report */
  const source = await ask(`POST ${C}/media/admin/sources`, as(admin.token, { kind: "news", name_en: "Contract Test Daily", name_te: "పరీక్ష పత్రిక", site_url: "https://daily.example.net/", feed_url: ask.base + "/healthz", allow: "headline", state: "AP", permission_note: "Invented permission for a contract test", permission_date: "2026-11-20", contact: "desk@daily.example.net" }));
  const sid = String(source.json.id);
  await ask(`POST ${C}/media/admin/sources/:id/enable`, as(second.token, {}, { params: { id: sid } }));
  const video = await ask(`POST ${C}/media/admin/videos`, as(admin.token, { link: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Contract test video", channel_name: "Contract Test Channel", state: "AP", permission_note: "Invented permission for a contract test", permission_date: "2026-11-20", contact: "desk@daily.example.net" }));
  if (video.json.id) await ask(`POST ${C}/media/admin/sources/:id/enable`, as(second.token, {}, { params: { id: String(video.json.id) } }));
  const channel = await ask(`POST ${C}/media/admin/sources`, as(admin.token, { kind: "live", name_en: "Contract Test Live", name_te: "పరీక్ష ఛానల్", lang: "te", site_url: "https://live.example.net/", stream_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", permission_note: "Invented permission for a contract test", permission_date: "2026-11-20", contact: "desk@live.example.net" }));
  if (channel.json.id) await ask(`POST ${C}/media/admin/sources/:id/enable`, as(second.token, {}, { params: { id: String(channel.json.id) } }));
  await ask(`GET ${C}/media/live`);
  await ask(`GET ${C}/media/watch`);
  const news = await ask(`GET ${C}/media/news`);
  const item = news.json.items?.[0]?.id ?? news.json.news?.[0]?.id;
  if (item) {
    await ask(`POST ${C}/media/click`, { body: { kind: "news", id: item } });
    await ask(`POST ${C}/media/report`, as(member.token, { kind: "news", id: item, reason: "wrong" }));
    const reports = await ask(`GET ${C}/media/admin/reports`, as(admin.token));
    const rid = reports.json.reports?.[0]?.id;
    if (rid) await ask(`POST ${C}/media/admin/reports/:id/resolve`, as(admin.token, { action: "dismiss" }, { params: { id: String(rid) } }));
  }
  await ask(`POST ${C}/media/admin/sources/:id/disable`, as(admin.token, {}, { params: { id: sid } }));
  await ask(`POST ${C}/media/admin/sources/:id/enable`, as(second.token, {}, { params: { id: sid } }));

  /* the v2 media reads (S-270): a library video approved by a second admin, and both lists a page at a time */
  const clip = await ask(`POST ${C}/videocast/admin`, as(admin.token, { title_en: "Contract test library video", title_te: "పరీక్ష వీడియో", note_en: "Invented for a contract test", credit: "Invented for a contract test", media_url: "http://localhost/contract.mp4", library: true, confirm_neutral: true, confirm_rights: true }));
  if (clip.json.id) await ask(`POST ${C}/videocast/admin/:id/approve`, as(second.token, { captions_hash: "" }, { params: { id: String(clip.json.id) } }));
  await ask(`GET ${C}/media/videos`, as(member.token));
  await ask(`GET ${C}/media/news`, { query: "limit=1" });

  /* issues: report with a photo-free body, me-too, own list, moderation */
  const mine = await ask(`POST ${C}/issues`, as(member.token, { category: "roads", village_lgd: VILLAGE, description_en: "The village road has a deep pothole near the bus stop" }));
  const issueId = String(mine.json.id ?? world.issueId);
  await ask(`POST ${C}/issues/:id/me-too`, as((await holder()).token, {}, { params: { id: world.issueId } }));
  await ask(`GET ${C}/issues/mine`, as(member.token));
  await ask(`GET ${C}/issues/mine/:id`, as(member.token, undefined, { params: { id: issueId } }));

  /* broadcast and video broadcasts */
  const poll = await ask(`POST ${C}/broadcast/admin`, as(admin.token, { title_en: "Contract test poll", title_te: "పరీక్ష పోల్", questions: [{ kind: "single", text_en: "Is the water supply reliable?", text_te: "నీటి సరఫరా సరిగ్గా ఉందా?", options: [{ label_en: "Yes", label_te: "అవును" }, { label_en: "No", label_te: "కాదు" }] }] }));
  if (poll.json.id) {
    await ask(`GET ${C}/broadcast/pending`, as(member.token));
    await ask(`GET ${C}/broadcast/admin/:id/results`, as(admin.token, undefined, { params: { id: String(poll.json.id) } }));
  }

  /* identity: sessions and own record */
  const someone = await holder();
  await createSessionAsync(someone.id, { label: "second device" });
  await ask(`GET ${C}/identity/me`, as(someone.token));
  const sessions = await ask(`GET ${C}/identity/sessions`, as(someone.token));
  const other = (sessions.json.sessions ?? []).find((s: any) => !s.current)?.id;
  if (other) await ask(`DELETE ${C}/identity/sessions/:id`, as(someone.token, undefined, { params: { id: String(other) } }));
  await ask(`POST ${C}/identity/logout`, as(someone.token, {}));
}
