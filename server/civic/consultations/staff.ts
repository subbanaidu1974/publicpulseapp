/**
 * Staff-side and media routes of a consultation (S-154), mounted with the registry (see ./index):
 *
 *  GET  /:id/corrections                          officer of the department | owner | panel | admin: corrections with ids, status and a per-clause diff
 *  POST /:id/audio/upload?clause=&group=          owner (officer / admin): raw audio body; type sniffed (audio only), size capped, sha256 recorded
 *  GET  /:id/clauses/:n/audio/:group              public: streams the stored file ONLY once a panel reviewer marked that exact recording reviewed
 *
 * Stored files live under CONSULT_AUDIO_DIR (default <CIVIC_MEDIA_DIR>/consultation-audio) in a folder per consultation, with a generated
 * file name; a client-supplied name never reaches the file system. An upload keeps the recording `recorded`/`placeholder` in the content;
 * only the human review row (POST /:id/audio/review) makes it playable.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { auditAsync, requireAuth } from "../core";
import { registerJob } from "../jobs";
import { rateAllowAsync } from "../identity/service";
import { surveyTx } from "../surveys/db";
import { registryNow } from "../surveys/types";
import { consultations, currentContent, getConsultation, isOwner, logEvent, staffRole, visible } from "./registry";
import { consultActor, fail, isRefusal, iso, lim, refusal, str, trim, wrap } from "./types";
import type { ClauseContent, ConsultationContent } from "./types";
import { readStored, withdrawCopy } from "../../media/serve";
import { matches } from "../../http/etag";

export const staffRouter = Router();

// ---------------------------------------------------------------------------------------------
// Corrections (staff view)
// ---------------------------------------------------------------------------------------------

const DIFF_FIELDS = ["original_text", "original_ref", "summary_en", "summary_te", "audio"] as const;
export interface ClauseDiff { clause: number; field: (typeof DIFF_FIELDS)[number]; before: unknown; after: unknown }

/** Field-by-field difference between two versions of the clause list. */
export function diffContent(before: ConsultationContent, after: ConsultationContent): ClauseDiff[] {
  const out: ClauseDiff[] = [];
  for (const a of after.clauses) {
    const b = before.clauses.find((x) => x.n === a.n);
    for (const f of DIFF_FIELDS) {
      const x = b ? (b as ClauseContent)[f] : undefined, y = (a as ClauseContent)[f];
      if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ clause: a.n, field: f, before: x ?? null, after: y ?? null });
    }
  }
  return out;
}

staffRouter.get("/:id/corrections", requireAuth, wrap(async (req, res) => {
  const c = await getConsultation(req.params.id);
  if (!c || !visible(c)) return fail(res, 404, "not_found");
  const me = req.person!.id, role = await staffRole(me, c);
  if (!(role === "admin" || role === "officer" || role === "panel" || await isOwner(me, c))) return fail(res, 403, "staff_only");
  const rows = await consultations().corrections(c.id, str(req.query.status) || undefined);
  const stored = await consultations().versionContents([c.id]);
  const versionContent = async (v: number): Promise<ConsultationContent | null> => {
    if (v === c.version) return currentContent(c);
    const json = stored.get(`${c.id}|${v}`);
    return json ? (JSON.parse(json) as ConsultationContent) : null;
  };
  const reviews = await consultations().panelReviews(c.id);
  const decided = (hash: string, decision: "approve" | "reject") => reviews.filter((x) => x.content_hash === hash && x.decision === decision).length;
  const corrections: Record<string, unknown>[] = [];
  for (const r of rows) {
    const to = JSON.parse(r.content_json) as ConsultationContent;
    const from = await versionContent(r.from_version);
    corrections.push({
      id: r.id, from_version: r.from_version, to_version: r.to_version, content_hash: r.content_hash, status: r.status, reason_en: r.reason_en, reason_te: r.reason_te,
      created_at: r.created_at, decided_at: r.decided_at, approvals: decided(r.content_hash, "approve"), rejections: decided(r.content_hash, "reject"), diff: from ? diffContent(from, to) : [],
    });
  }
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ consultation_id: c.id, current_version: c.version, corrections });
}));

// ---------------------------------------------------------------------------------------------
// Audio: storage, upload, serve
// ---------------------------------------------------------------------------------------------

export const audioDir = (): string => path.resolve(process.env.CONSULT_AUDIO_DIR || path.join(process.env.CIVIC_MEDIA_DIR || path.join(process.cwd(), "data", "civic-media"), "consultation-audio"));
export const audioMaxBytes = (): number => { const n = Number(process.env.CONSULT_AUDIO_MAX_BYTES); return Number.isFinite(n) && n >= 1024 ? Math.floor(n) : 5 * 1024 * 1024; };

/** The audio type from the file's own bytes (never from the header or the name). Null = not audio we accept. */
export function sniffAudio(b: Buffer): { mime: string; ext: string } | null {
  if (b.length < 12) return null;
  const at = (o: number, s: string) => b.subarray(o, o + s.length).toString("latin1") === s;
  if (at(0, "OggS")) return { mime: "audio/ogg", ext: "ogg" };
  if (at(0, "RIFF") && at(8, "WAVE")) return { mime: "audio/wav", ext: "wav" };
  if (at(0, "fLaC")) return { mime: "audio/flac", ext: "flac" };
  if (at(0, "ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return { mime: "audio/mpeg", ext: "mp3" };
  if (at(4, "ftyp")) return { mime: "audio/mp4", ext: "m4a" };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { mime: "audio/webm", ext: "webm" };
  return null;
}

const rawAudio = (req: Request, res: Response, next: NextFunction): void => {
  const max = audioMaxBytes();
  express.raw({ type: () => true, limit: max })(req, res, (err?: unknown) => {
    if (!err) return next();
    const e = err as { status?: number; type?: string };
    if (e.status === 413 || e.type === "entity.too.large") return fail(res, 413, "audio_too_large", { max_bytes: max });
    return fail(res, 400, "audio_invalid");
  });
};

const reviewedAlready = () => refusal(409, "audio_already_reviewed", { hint: "a reviewed recording cannot be replaced; propose a correction with a new file id" });
const unlinkStored = (rel: string): void => { try { fs.unlinkSync(path.join(audioDir(), rel)); } catch { /* already gone */ } };

staffRouter.post("/:id/audio/upload", requireAuth, rawAudio, wrap(async (req, res) => {
  const now = registryNow(), me = req.person!.id;
  const c = await getConsultation(req.params.id);
  if (!c) return fail(res, 404, "not_found");
  if (!(await isOwner(me, c))) return fail(res, c.status === "draft" ? 404 : 403, c.status === "draft" ? "not_found" : "owner_only");
  if (!(await rateAllowAsync(`consult:audio:${me}`, 20, 60_000))) return fail(res, 429, "too_many_requests");
  const n = Number(req.query.clause), group = trim(req.query.group, lim("max_group_chars"));
  const a = (await currentContent(c)).clauses.find((x) => x.n === n)?.audio.find((x) => x.group === group);
  if (!a) return fail(res, 404, "audio_not_found", { hint: "add the recording (group, file_id, duration) to the clause first" });
  if (!a.file_id) return fail(res, 409, "audio_file_id_missing");
  if (await consultations().isAudioReviewed(c.id, n, group, a.file_id)) { const r = reviewedAlready(); return fail(res, r.status, r.code, r.extra); }
  const declared = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (declared && !declared.startsWith("audio/") && declared !== "application/octet-stream") return fail(res, 415, "audio_type_unsupported", { declared });
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!body.length) return fail(res, 400, "audio_empty");
  const kind = sniffAudio(body);
  if (!kind) return fail(res, 415, "audio_type_unsupported", { hint: "ogg, wav, mp3, m4a, webm or flac audio only" });
  const sha = crypto.createHash("sha256").update(body).digest("hex");
  const rel = path.join(c.id, `${crypto.randomUUID()}.${kind.ext}`);
  const abs = path.join(audioDir(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, { mode: 0o640 });
  const out = await surveyTx(async (tx, log) => {
    const row = (await consultations(tx).lock(c.id))!;
    if (await consultations(tx).isAudioReviewed(c.id, n, group, a.file_id!)) return reviewedAlready(); // reviewed while the file was written
    const old = await consultations(tx).audioFile(c.id, a.file_id!);
    await consultations(tx).replaceAudioFile({ id: crypto.randomUUID(), consultation_id: c.id, clause_n: n, group_key: group, file_id: a.file_id!, mime: kind.mime, bytes: body.length, sha256: sha, path: rel, uploader_pseudonym: consultActor(me), uploaded_at: iso(now) });
    if (row.registered_at) await logEvent(tx, c.id, "audio_uploaded", { clause: n, group, file_id: a.file_id, sha256: sha, bytes: body.length }, now);
    log(me, "consultation.audio.upload", "consultation:" + c.id, { clause: n, group, bytes: body.length });
    return { replaced: old?.path };
  });
  if (isRefusal(out)) { unlinkStored(rel); return fail(res, out.status, out.code, out.extra); }
  if (out.replaced) unlinkStored(out.replaced);
  res.status(201).json({ ok: true, clause: n, group, file_id: a.file_id, mime: kind.mime, bytes: body.length, sha256: sha, status: a.status, reviewed: false, hint: "playable only after a panel reviewer marks it reviewed" });
}));

// Removal and retention (S-262). Recordings go with their consultation; no code path deletes a consultation today, and the foreign key on
// consultation_audio_files means one that does must call this first. CONSULT_AUDIO_RETENTION_DAYS (unset: kept) removes them that long after the
// consultation closed. 180 is the recommended value; a counsel figure replaces it.

/** Days after close that recordings are kept, or null to keep them. Anything that is not a whole number of days, 1 or more, keeps them. */
export function audioRetentionDays(): number | null {
  const v = (process.env.CONSULT_AUDIO_RETENTION_DAYS ?? "").trim();
  return /^[1-9]\d{0,4}$/.test(v) ? Number(v) : null;
}

/** Every recording of one consultation: the copy in the object store is withdrawn first, then the file, then the row. */
export async function removeConsultationAudio(consultationId: string): Promise<number> {
  const files = await consultations().audioFiles(consultationId);
  const root = audioDir() + path.sep;
  for (const f of files) {
    await withdrawCopy("consultation_audio", f.id);
    const abs = path.join(audioDir(), f.path);
    if (abs.startsWith(root)) fs.rmSync(abs, { force: true }); // throws when the file cannot be removed, so the row stays for the next run
    await consultations().deleteAudioFile(f.id);
  }
  return files.length;
}

export async function purgeClosedConsultationAudio(now: Date = new Date()): Promise<{ consultations: number; files: number; failed: number }> {
  const out = { consultations: 0, files: 0, failed: 0 };
  const days = audioRetentionDays();
  if (days === null) return out;
  for (const id of await consultations().closedWithAudio(new Date(now.getTime() - days * 86_400_000).toISOString(), 100)) {
    try {
      const n = await removeConsultationAudio(id);
      out.consultations++; out.files += n;
      await auditAsync("system", "consultation.audio.retention", "consultation:" + id, { files: n, days });
    } catch (e) { out.failed++; console.error("[consultations] audio retention", (e as Error).message); }
  }
  return out;
}
registerJob({ name: "consultationAudioRetention", intervalMs: 3_600_000, run: (now) => purgeClosedConsultationAudio(now) });

/** `Range: bytes=a-b` -> [start, end] inclusive; null = no/ignored header; "bad" = unsatisfiable. */
export function parseRange(h: string | undefined, size: number): [number, number] | null | "bad" {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number, end: number;
  if (m[1] === "") { const len = Number(m[2]); if (!len) return "bad"; start = Math.max(0, size - len); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return "bad";
  return [start, end];
}

staffRouter.get("/:id/clauses/:n/audio/:group", wrap(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  const miss = (status: number, code: string, extra: Record<string, unknown> = {}) => { res.setHeader("Cache-Control", "no-store"); fail(res, status, code, extra); };
  if (!(await rateAllowAsync(`consultpub:audio:${req.ip || "?"}`, 240, 60_000))) return miss(429, "too_many_requests");
  const c = await getConsultation(req.params.id);
  if (!visible(c)) return miss(404, "not_found");
  const n = Number(req.params.n), group = req.params.group;
  const a = (await currentContent(c)).clauses.find((x) => x.n === n)?.audio.find((x) => x.group === group);
  if (!a || !a.file_id) return miss(404, "audio_not_found");
  if (a.status !== "recorded" || !(await consultations().isAudioReviewed(c.id, n, group, a.file_id))) return miss(409, "audio_not_reviewed", { status: a.status === "recorded" ? "recorded" : "placeholder" });
  const f = await consultations().audioFile(c.id, a.file_id);
  const abs = f ? path.join(audioDir(), f.path) : "";
  const copy = f ? await readStored("consultation_audio", f.id) : null; // a migrated recording comes from the object store (S-259)
  if (!f || copy?.state === "withdrawn" || (copy?.state !== "stored" && (!abs.startsWith(audioDir() + path.sep) || !fs.existsSync(abs)))) return miss(404, "audio_file_missing");
  // Content that may still be replaced by a correction (in review) is never cached; settled content may be.
  res.setHeader("Cache-Control", c.status === "in_review" ? "no-store" : "public, max-age=300");
  res.setHeader("Content-Type", f.mime);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", `"${f.sha256}"`);
  res.setHeader("Content-Disposition", 'inline; filename="audio"');
  // S-268 (L5): If-None-Match is a list of tags, or *, as HTTP says
  if (matches(req.headers["if-none-match"], `"${f.sha256}"`)) { res.status(304).end(); return; }
  const size = f.bytes;
  const rg = parseRange(req.headers.range, size);
  if (rg === "bad") { res.setHeader("Content-Range", `bytes */${size}`); res.status(416).end(); return; }
  const [start, end] = rg ?? [0, size - 1];
  if (rg) { res.status(206); res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`); }
  res.setHeader("Content-Length", String(end - start + 1));
  if (req.method === "HEAD") { res.end(); return; }
  if (copy?.state === "stored") { res.end(copy.data.subarray(start, end + 1)); return; }
  const stream = fs.createReadStream(abs, { start, end });
  stream.on("error", () => { if (!res.headersSent) fail(res, 500, "internal_error"); else res.destroy(); });
  stream.pipe(res);
}));
