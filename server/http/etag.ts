/**
 * A JSON answer with a validator (S-270): the ETag is a hash of exactly the bytes sent, and a request that already has them (If-None-Match) gets
 * 304 with no body. It sets no Cache-Control: the route says who may keep a copy.
 */
import crypto from "node:crypto";
import type { Request, Response } from "express";

export const etagOf = (text: string): string => `"${crypto.createHash("sha256").update(text).digest("base64url")}"`;

/** True when If-None-Match names this entity: `*`, or the tag, strong or weak, anywhere in the list (RFC 9110 section 13.1.2, weak comparison). */
export function matches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  return header.trim() === "*" || header.split(",").some((t) => bare(t) === bare(etag));
}

export function sendWithEtag(req: Request, res: Response, body: unknown): void {
  const text = JSON.stringify(body);
  const etag = etagOf(text);
  res.setHeader("ETag", etag);
  if ((req.method === "GET" || req.method === "HEAD") && matches(req.get("If-None-Match"), etag)) { res.status(304).end(); return; }
  res.type("application/json").send(text);
}
