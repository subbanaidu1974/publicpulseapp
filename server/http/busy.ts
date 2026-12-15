/**
 * The answer to a request that waited too long for a database connection (S-302, decision L4): 503, a Retry-After header and the plain notice
 * "service busy, try again". Only a store on MySQL raises DbBusyError; a store on SQLite never does, so nothing changes there.
 *
 * `dbBusyHandler()` is an Express error handler that answers it and passes every other error on. It must come before the handler that turns
 * unknown errors into a 500. The body also carries the fields the browser already understands as "this call was shed" (degraded, shed,
 * notice_en, notice_te, retry_after_seconds: src/lib/degraded.ts), so the site-wide banner shows the notice with a retry countdown.
 */
import type { ErrorRequestHandler, Response } from "express";
import { DbBusyError } from "../data/types";
import { requestIdOf } from "./errors";

export const BUSY_NOTICE_EN = "service busy, try again";
/** Machine draft, awaiting native-speaker review (as the other Telugu notices of the degraded banner). */
export const BUSY_NOTICE_TE = "సేవ రద్దీగా ఉంది, మళ్లీ ప్రయత్నించండి";

export const isDbBusy = (e: unknown): e is DbBusyError => e instanceof DbBusyError || (e as { name?: string } | null)?.name === "DbBusyError";

export function sendBusy(res: Response, e: DbBusyError): void {
  if (res.headersSent) return;
  const retry = Math.max(1, Math.round(e.retryAfterSeconds));
  res.set({ "Retry-After": String(retry), "Cache-Control": "no-store" });
  res.status(503).json({
    error: "service_busy", code: "service_busy", message: BUSY_NOTICE_EN, request_id: requestIdOf(res),
    degraded: true, shed: "db_busy", notice_en: BUSY_NOTICE_EN, notice_te: BUSY_NOTICE_TE, retry_after_seconds: retry,
  });
}

export function dbBusyHandler(): ErrorRequestHandler {
  return (err, _req, res, next) => {
    if (!isDbBusy(err)) return next(err);
    if (res.headersSent) return next(err);
    sendBusy(res, err);
  };
}
