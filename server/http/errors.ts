/**
 * One error body for the API (S-265): `{ error, code, message, request_id }`. Fields a route already sent are kept (`extra`), so a client that
 * reads the old shape sees nothing change except two additions. `request_id` is the id the request context put on the response
 * (server/obs.ts, header X-Request-Id), so a person can quote it and an operator can find the log line.
 * Wave 1 uses it in the media hub; other routes still answer in their older shapes.
 */
import crypto from "node:crypto";
import type { Response } from "express";

export interface ErrorBody { error: string; code: string; message: string; request_id: string; [extra: string]: unknown }

/** The request id of this response; one is made (and put on the response) when no request context ran, so the body and the header always agree. */
export function requestIdOf(res: Response): string {
  const have = res.getHeader("X-Request-Id");
  if (typeof have === "string" && have) return have;
  const made = crypto.randomUUID();
  if (!res.headersSent) res.setHeader("X-Request-Id", made);
  return made;
}

/** `error` is the code unless `extra.error` carries the text a route already used there. */
export function sendError(res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  const body: ErrorBody = { error: code, ...extra, code, message, request_id: requestIdOf(res) };
  res.status(status).json(body);
}
