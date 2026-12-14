/**
 * Safety scan for media objects, through the same MediaScanner interface the issue uploads use (S-147). The default scanner is the heuristic one:
 * it looks for disguised executables, scripts and the EICAR test string. It is NOT a virus scanner; a real one is installed with setMediaScanner().
 */
import { getMediaScanner, type MediaScanner, type ScanVerdict } from "../civic/issues/media";

/** Window size for the heuristic scanner, which caps what one call may be given (at the small sizes of today's issue uploads). */
const WINDOW = 1024 * 1024;
const OVERLAP = 4096;
/** The file's own first bytes lead every later window, so the checks that look at the start of a file see the real start. */
const HEAD = 16;

export async function scanContent(data: Buffer, mime: string, scanner: MediaScanner = getMediaScanner()): Promise<ScanVerdict> {
  const ctx = { kind: mime.startsWith("image/") ? "photo" as const : "voice" as const, mime };
  // A real scanner gets the whole file. The heuristic one gets it in overlapping windows, so every byte is looked at whatever the size;
  // the size limit for a media object is the purpose cap, checked before the upload starts.
  return scanner.name === "heuristic" ? heuristicWindows(data, ctx, scanner) : scanner.scan(data, ctx);
}

export async function heuristicWindows(data: Buffer, ctx: Parameters<MediaScanner["scan"]>[1], scanner: MediaScanner): Promise<ScanVerdict> {
  if (data.length <= WINDOW) return scanner.scan(data, ctx);
  for (let from = 0; from < data.length; from += WINDOW - OVERLAP) {
    const part = data.subarray(from, from + WINDOW);
    const v = await scanner.scan(from === 0 ? part : Buffer.concat([data.subarray(0, HEAD), part]), ctx);
    if (!v.ok) return v;
    if (from + WINDOW >= data.length) break;
  }
  return { ok: true };
}
