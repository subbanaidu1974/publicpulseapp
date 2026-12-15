import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * The read-only window of the cutover (S-256): while it is on, every request that could write answers 503 and reads carry on, so the SQLite
 * files do not change while they are copied. It is ONE middleware, mounted once in server.ts. The window is on when either
 *   - the flag file exists (PP_READ_ONLY_FILE, default data/read-only.flag; `npm run cutover -- window on` creates it, `window off` removes it), or
 *   - PP_READ_ONLY=1 is set in the environment of the process.
 * The file is the switch because a running server can see it change without a restart (it is looked at about once a second). Rolling back is
 * switching the window off: nothing else changed, the SQLite stores were only read.
 * Reads (GET, HEAD, OPTIONS) always pass. Everything else, including a webhook POST, gets 503 with Retry-After; providers retry those.
 */
export const readOnlyFile = (env: NodeJS.ProcessEnv = process.env): string => env.PP_READ_ONLY_FILE || path.join("data", "read-only.flag");

export function windowActive(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PP_READ_ONLY === "1") return true;
  try { return fs.existsSync(readOnlyFile(env)); } catch { return false; }
}
export function enterWindow(env: NodeJS.ProcessEnv = process.env, note = "cutover"): string {
  const f = readOnlyFile(env);
  fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ since: new Date().toISOString(), note }) + "\n");
  return f;
}
export function leaveWindow(env: NodeJS.ProcessEnv = process.env): boolean {
  const f = readOnlyFile(env);
  if (!fs.existsSync(f)) return false;
  fs.rmSync(f);
  return true;
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export function readOnlyWindow(opts: { env?: NodeJS.ProcessEnv; retryAfterSeconds?: number; checkEveryMs?: number } = {}): RequestHandler {
  const env = opts.env ?? process.env, retry = opts.retryAfterSeconds ?? 120, every = opts.checkEveryMs ?? 1000;
  let on = false, checked = 0;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (SAFE.has(req.method)) return next();
    const now = Date.now();
    if (now - checked >= every) { on = windowActive(env); checked = now; }
    if (!on) return next();
    res.setHeader("Retry-After", String(retry));
    res.setHeader("Cache-Control", "no-store");
    const notice = "The service is read-only for a short maintenance window. Nothing was saved; try again in a few minutes.";
    // degraded / shed / notice_*: the fields the browser already shows as a notice with a retry countdown (src/lib/degraded.ts, S-256 window flow)
    res.status(503).json({ error: "read_only_window", code: "read_only_window", message: notice, retry_after_seconds: retry, degraded: true, shed: "read_only_window", notice_en: notice, notice_te: "కొద్దిసేపు నిర్వహణ కారణంగా సేవ చదవడానికి మాత్రమే. ఏదీ సేవ్ కాలేదు; కొన్ని నిమిషాల తర్వాత మళ్లీ ప్రయత్నించండి." });
  };
}
