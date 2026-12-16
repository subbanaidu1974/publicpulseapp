/**
 * Rules by purpose (docs/backend/MEDIA_STORAGE.md section 5) and what the server does to a file of each type before it may be read.
 * Numbers marked "proposal" in that table are for the owner (S-246, S-257); each cap can be changed with MEDIA_MAX_BYTES_<PURPOSE>.
 */
import { mediaRetentionDays, photoMaxDim, photoMaxPixels, imageDimensions, stripId3, stripJpeg, stripPng, unsupportedImage, MediaError } from "../civic/issues/media";
import { stripMp4 } from "./mp4Strip";

export const PURPOSES = ["issue_photo", "consultation_audio", "video", "video_poster", "source_logo", "public_photo"] as const;
export type Purpose = (typeof PURPOSES)[number];

export interface PurposeRule {
  /** Who may start an upload. */
  who: "member" | "admin" | "reviewer";
  maxBytes: number;
  /** True while the owner has not confirmed the number. */
  proposal: boolean;
  types: string[];
  /** Private objects are only served through the authorised route; public ones may have a shareable URL. */
  visibility: "private" | "public";
  /** Encrypted by the application (AES-GCM) on top of whatever the store does. */
  appEncrypt: boolean;
  /** Days kept after the file is ready, from an existing retention rule; null = until it is taken down. */
  retentionDays: () => number | null;
}

const MB = 1024 * 1024;
const forever = () => null;

export const RULES: Record<Purpose, PurposeRule> = {
  issue_photo: { who: "member", maxBytes: 8 * MB, proposal: false, types: ["image/jpeg", "image/png"], visibility: "private", appEncrypt: true, retentionDays: () => mediaRetentionDays() },
  // No retention period for consultation audio exists in the code or in docs/RETENTION.md, so none is invented here.
  consultation_audio: { who: "member", maxBytes: 10 * MB, proposal: false, types: ["audio/webm", "audio/mpeg", "audio/mp4"], visibility: "private", appEncrypt: true, retentionDays: forever },
  video: { who: "admin", maxBytes: 500 * MB, proposal: true, types: ["video/mp4", "video/webm", "video/quicktime"], visibility: "private", appEncrypt: false, retentionDays: forever },
  video_poster: { who: "admin", maxBytes: 2 * MB, proposal: false, types: ["image/jpeg", "image/png", "image/webp"], visibility: "public", appEncrypt: false, retentionDays: forever },
  // SVG is in the design table "sanitised". There is no SVG sanitiser in the project, so SVG is refused rather than half-cleaned.
  source_logo: { who: "admin", maxBytes: 500 * 1024, proposal: false, types: ["image/png", "image/webp"], visibility: "public", appEncrypt: false, retentionDays: forever },
  public_photo: { who: "reviewer", maxBytes: 3 * MB, proposal: false, types: ["image/jpeg", "image/webp"], visibility: "public", appEncrypt: false, retentionDays: forever },
};

export const isPurpose = (v: unknown): v is Purpose => typeof v === "string" && (PURPOSES as readonly string[]).includes(v);

export function capFor(p: Purpose): number {
  const v = Number(process.env[`MEDIA_MAX_BYTES_${p.toUpperCase()}`]);
  return Number.isSafeInteger(v) && v > 0 ? v : RULES[p].maxBytes;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
export const extFor = (mime: string): string => EXT[mime] ?? "bin";

const at = (b: Buffer, o: number, s: string): boolean => b.length >= o + s.length && b.toString("latin1", o, o + s.length) === s;

/** True when the leading bytes are those of the declared type (never trusting the name or the declared type alone). */
export function contentMatches(data: Buffer, mime: string): boolean {
  switch (mime) {
    case "image/jpeg": return data.length > 2 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case "image/png": return data.length > 8 && data[0] === 0x89 && at(data, 1, "PNG\r\n");
    case "image/webp": return at(data, 0, "RIFF") && at(data, 8, "WEBP");
    case "audio/webm": case "video/webm": return data.length > 4 && data.readUInt32BE(0) === 0x1a45dfa3;
    case "audio/mpeg": return at(data, 0, "ID3") || (data.length > 2 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0 && (data[1] & 0x06) !== 0);
    // MP4 family: an "ftyp" box first. HEIC and AVIF use the same box and are not video or audio.
    case "audio/mp4": case "video/mp4": return at(data, 4, "ftyp") && !unsupportedImage(data) && !at(data, 8, "qt  ");
    case "video/quicktime": return at(data, 4, "ftyp") && at(data, 8, "qt  ");
    default: return false;
  }
}

/** Rewrite a WebP without its EXIF and XMP chunks (location and camera details), and clear the header flags that announce them. */
export function stripWebp(b: Buffer): Buffer {
  const out: Buffer[] = [];
  let i = 12;
  while (i < b.length) {
    if (i + 8 > b.length) throw new MediaError(422, "corrupt WebP");
    const type = b.toString("latin1", i, i + 4);
    const len = b.readUInt32LE(i + 4);
    const end = i + 8 + len + (len & 1);
    if (i + 8 + len > b.length) throw new MediaError(422, "corrupt WebP");
    if (type !== "EXIF" && type !== "XMP ") {
      const chunk = Buffer.from(b.subarray(i, Math.min(end, b.length)));
      if (type === "VP8X" && len >= 1) chunk[8] &= ~0x0c;
      out.push(chunk);
      if (end > b.length) out.push(Buffer.alloc(1)); // the pad byte of an odd last chunk
    }
    i = end;
  }
  if (!out.length) throw new MediaError(422, "corrupt WebP");
  const body = Buffer.concat(out);
  const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}

/**
 * The bytes that are kept: metadata removed from JPEG, PNG, WebP, MP3 (ID3) and MP4/QuickTime (mp4Strip.ts). WebM is kept as received (its tags
 * are not rewritten here). Throws MediaError for a corrupt file or an oversized image.
 */
export function cleanContent(data: Buffer, mime: string): Buffer {
  if (mime === "image/jpeg" || mime === "image/png") {
    const dim = imageDimensions(data, mime);
    if (dim && (dim.width > photoMaxDim() || dim.height > photoMaxDim() || dim.width * dim.height > photoMaxPixels())) throw new MediaError(422, "image dimensions too large");
    return mime === "image/jpeg" ? stripJpeg(data) : stripPng(data);
  }
  if (mime === "image/webp") return stripWebp(data);
  if (mime === "audio/mpeg") return stripId3(data);
  if (mime === "video/mp4" || mime === "audio/mp4" || mime === "video/quicktime") return stripMp4(data);
  return data;
}
