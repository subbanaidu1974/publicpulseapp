/**
 * Thumbnails for image media (S-258). `Thumbnailer` is the interface; the service asks the installed one for a small copy of a CLEANED image
 * (metadata already removed) and stores it as the `thumb` variant. A thumbnailer returns null for a type it cannot do, and a failure never fails
 * the upload: the object is then simply served without a thumbnail.
 *
 * Built in: `PngThumbnailer`, a real, dependency-free downscaler for non-interlaced 8-bit grey, RGB and RGBA PNG (box averaging; the output carries
 * no ancillary chunks). JPEG and WebP need an image library: with MEDIA_THUMBNAILER=sharp the `SharpThumbnailer` below does all three; without it those get no thumbnail. `SimulatedThumbnailer` stands in for such a library in tests.
 * Off unless MEDIA_THUMBNAILS=1.
 */
import zlib from "node:zlib";

export interface Thumb { data: Buffer; width: number; height: number; contentType: string }
export interface Thumbnailer { name: string; make(data: Buffer, mime: string, maxEdge: number): Thumb | null | Promise<Thumb | null> }

export const thumbnailsEnabled = (): boolean => process.env.MEDIA_THUMBNAILS === "1";
export const thumbnailEdge = (): number => { const v = Number(process.env.MEDIA_THUMBNAIL_EDGE); return Number.isSafeInteger(v) && v >= 16 && v <= 2048 ? v : 320; };

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

const paeth = (a: number, b: number, c: number): number => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
const MAX_PIXELS = 40_000_000;

export class PngThumbnailer implements Thumbnailer {
  name = "png-builtin";
  make(data: Buffer, mime: string, maxEdge: number): Thumb | null {
    if (mime !== "image/png") return null;
    try { return this.run(data, maxEdge); } catch { return null; }
  }
  private run(b: Buffer, maxEdge: number): Thumb | null {
    let i = 8, w = 0, h = 0, type = -1;
    const idat: Buffer[] = [];
    while (i + 12 <= b.length) {
      const len = b.readUInt32BE(i), t = b.toString("latin1", i + 4, i + 8), end = i + 12 + len;
      if (end > b.length) return null;
      if (t === "IHDR") {
        if (len !== 13 || b[i + 16] !== 8 || b[i + 20] !== 0) return null; // 8-bit, not interlaced
        w = b.readUInt32BE(i + 8); h = b.readUInt32BE(i + 12); type = b[i + 17];
      } else if (t === "IDAT") idat.push(b.subarray(i + 8, i + 8 + len));
      else if (t === "IEND") break;
      i = end;
    }
    const ch = type === 0 ? 1 : type === 2 ? 3 : type === 6 ? 4 : 0;
    if (!ch || !w || !h || w * h > MAX_PIXELS) return null;
    const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (w * ch + 1) * h });
    const stride = w * ch;
    if (raw.length !== (stride + 1) * h) return null;
    const px = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)];
      for (let x = 0; x < stride; x++) {
        const v = raw[y * (stride + 1) + 1 + x];
        const a = x >= ch ? px[y * stride + x - ch] : 0, up = y ? px[(y - 1) * stride + x] : 0, c = x >= ch && y ? px[(y - 1) * stride + x - ch] : 0;
        px[y * stride + x] = (v + (f === 0 ? 0 : f === 1 ? a : f === 2 ? up : f === 3 ? (a + up) >> 1 : f === 4 ? paeth(a, up, c) : (() => { throw new Error("bad filter"); })())) & 0xff;
      }
    }
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale)), th = Math.max(1, Math.round(h * scale));
    const out = Buffer.alloc((tw * ch + 1) * th);
    for (let ty = 0; ty < th; ty++) {
      const y0 = Math.floor((ty * h) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
      for (let tx = 0; tx < tw; tx++) {
        const x0 = Math.floor((tx * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
        for (let c = 0; c < ch; c++) {
          let sum = 0, n = 0;
          for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += px[y * stride + x * ch + c]; n++; }
          out[ty * (tw * ch + 1) + 1 + tx * ch + c] = Math.round(sum / n);
        }
      }
    }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(tw, 0); ihdr.writeUInt32BE(th, 4); ihdr[8] = 8; ihdr[9] = type;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(out)), chunk("IEND", Buffer.alloc(0))]);
    return { data: png, width: tw, height: th, contentType: "image/png" };
  }
}

/**
 * The real image library (sharp, S-258): JPEG, PNG and WebP, any size up to the pixel limit, output in the same type, longest side at most `maxEdge`, no
 * metadata kept (sharp drops EXIF, XMP and ICC profiles unless asked to keep them). Chosen with MEDIA_THUMBNAILER=sharp together with MEDIA_THUMBNAILS=1.
 * The library is loaded on first use, so a server that never makes thumbnails never loads its native code. A failure returns null: the upload is kept
 * and served without a thumbnail.
 */
export class SharpThumbnailer implements Thumbnailer {
  name = "sharp";
  async make(data: Buffer, mime: string, maxEdge: number): Promise<Thumb | null> {
    const fmt = mime === "image/jpeg" ? "jpeg" : mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : null;
    if (!fmt) return null;
    try {
      const sharp = (await import("sharp")).default;
      const pipe = sharp(data, { limitInputPixels: MAX_PIXELS, failOn: "error", sequentialRead: true }).resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true });
      const { data: out, info } = await (fmt === "jpeg" ? pipe.jpeg({ quality: 80, mozjpeg: false }) : fmt === "webp" ? pipe.webp({ quality: 80 }) : pipe.png()).toBuffer({ resolveWithObject: true });
      return { data: out, width: info.width, height: info.height, contentType: mime };
    } catch { return null; }
  }
}

/** A stand-in for an image library, for tests: does any image type, and marks its output so it cannot pass for a real picture. */
export class SimulatedThumbnailer implements Thumbnailer {
  name = "simulated";
  fail = false;
  make(data: Buffer, mime: string, maxEdge: number): Thumb | null {
    if (this.fail) throw new Error("simulated thumbnailer failure");
    if (!mime.startsWith("image/")) return null;
    return { data: Buffer.from(`SIMULATED-THUMBNAIL ${mime} ${Math.min(maxEdge, data.length)}`), width: Math.min(maxEdge, 16), height: Math.min(maxEdge, 16), contentType: "image/png" };
  }
}

let installed: Thumbnailer | null | undefined;
/** Install another thumbnailer (an image library, once one is chosen), or null for none. `undefined` restores the default. */
export function setThumbnailer(t: Thumbnailer | null | undefined): void { installed = t; }
export function getThumbnailer(): Thumbnailer | null {
  if (installed !== undefined) return installed;
  if (!thumbnailsEnabled()) return null;
  return process.env.MEDIA_THUMBNAILER === "sharp" ? new SharpThumbnailer() : new PngThumbnailer();
}
