/**
 * Serving a stored object by bytes (S-303, wave 8 D3). A request with `Range` reads only the bytes asked for: the local store opens the file at the
 * offset, the S3 store sends a `Range` request, and the answer is streamed. Nothing here puts a whole file in memory, so a 500 MB video seeks as
 * cheaply as a 5 MB one. A bad or unsatisfiable range answers 416; a request without `Range` answers 200 with the whole file, streamed.
 *
 * A store without `getRange` (the in-memory simulator, a test stub) falls back to reading the object whole: only for stores that are not real ones.
 */
import { Readable } from "node:stream";
import type { Response } from "express";
import { parseRange } from "../civic/consultations/staff";
import { MediaError } from "../civic/issues/media";
import { matches } from "../http/etag";
import type { ObjectStore } from "./objectStore";

/** Something that has a size and can open any inclusive byte range of itself. `open` gives null when the bytes are gone. */
export interface RangedObject { size: number; open(start: number, end: number): Promise<Readable | null> }

/** A buffer already in memory (captions, a generated playlist, a small file that had to be decrypted whole). */
export function bufferObject(data: Buffer): RangedObject {
  return { size: data.length, open: async (start, end) => Readable.from([data.subarray(start, end + 1)]) };
}

/** The stored object at `key`, or null when there is none. Costs one `head`; no bytes are read. */
export async function storedObject(store: ObjectStore, key: string): Promise<RangedObject | null> {
  const head = await store.head(key);
  if (!head) return null;
  return {
    size: head.size,
    open: async (start, end) => {
      if (store.getRange) return store.getRange(key, start, end);
      const whole = await store.get(key);
      return whole ? Readable.from([whole.subarray(start, end + 1)]) : null;
    },
  };
}

const notFound = (): MediaError => new MediaError(404, "no such media", { code: "not_found" });

export interface SendOptions { range?: string; sha?: string | null; ifNoneMatch?: string; headOnly?: boolean }

/**
 * Sends `obj` with the media headers. `sha` (a public object's stored digest) becomes the ETag, so a copy that is still current is answered 304
 * without any bytes being read (S-268). Throws a 404 MediaError when the object has gone, before anything is sent.
 */
export async function sendObject(res: Response, obj: RangedObject, mime: string, cache: string, o: SendOptions = {}): Promise<void> {
  if (o.sha) {
    const etag = `"${o.sha}"`;
    res.setHeader("ETag", etag);
    if (matches(o.ifNoneMatch, etag)) { res.setHeader("Cache-Control", cache); res.status(304).end(); return; }
  }
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Cache-Control", cache);
  res.setHeader("Accept-Ranges", "bytes"); // a video player seeks with ranges
  const r = parseRange(o.range, obj.size);
  if (r === "bad") { res.setHeader("Content-Range", `bytes */${obj.size}`); res.status(416).end(); return; }
  const [start, end] = r ?? [0, obj.size - 1];
  const length = obj.size === 0 ? 0 : end - start + 1;
  const send = !o.headOnly && length > 0;
  const stream = send ? await obj.open(start, end) : null;
  if (send && !stream) throw notFound(); // before any length or status is set, so the refusal is a clean 404
  if (r) res.setHeader("Content-Range", `bytes ${start}-${end}/${obj.size}`);
  res.setHeader("Content-Length", String(length));
  res.status(r ? 206 : 200);
  if (!stream) { res.end(); return; }
  await new Promise<void>((resolve) => {
    stream.on("error", (e) => {
      console.error("[media] a stored object could not be read:", (e as Error).message);
      res.destroy(); // the status line is out: the client sees a cut connection, never a short file that looks whole
      resolve();
    });
    res.on("close", () => { stream.destroy(); resolve(); });
    stream.pipe(res);
  });
}
