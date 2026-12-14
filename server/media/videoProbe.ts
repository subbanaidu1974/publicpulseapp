/**
 * How long a video is, read from the container (S-260): the `mvhd` box of MP4 and QuickTime, the Info element of WebM. No program is run and nothing
 * is decoded, so this is what the file SAYS about itself. Null when it does not say (a browser recording often does not); a limit then refuses it.
 */

/** The content of the first MP4 box of this type between `from` and `to`, as [start, end]. */
function box(b: Buffer, type: string, from: number, to: number): [number, number] | null {
  for (let i = from; i + 8 <= to;) {
    let size = b.readUInt32BE(i), head = 8;
    if (size === 1) { if (i + 16 > to) return null; size = Number(b.readBigUInt64BE(i + 8)); head = 16; }
    else if (size === 0) size = to - i;
    if (size < head || i + size > to) return null;
    if (b.toString("latin1", i + 4, i + 8) === type) return [i + head, i + size];
    i += size;
  }
  return null;
}

function mp4Seconds(b: Buffer): number | null {
  const moov = box(b, "moov", 0, b.length);
  const mvhd = moov && box(b, "mvhd", moov[0], moov[1]);
  if (!mvhd) return null;
  const [s, e] = mvhd, long = b[s] === 1;
  if (e - s < (long ? 32 : 20)) return null;
  const scale = b.readUInt32BE(s + (long ? 20 : 12));
  const length = long ? Number(b.readBigUInt64BE(s + 24)) : b.readUInt32BE(s + 16);
  return scale && length ? length / scale : null;
}

/** An EBML variable-length number at `i`: its value (with the length marker for ids), its size in bytes, and whether every value bit is set ("unknown"). */
function vint(b: Buffer, i: number, id: boolean): { v: number; n: number; unknown: boolean } | null {
  if (i >= b.length || b[i] === 0) return null;
  const n = Math.clz32(b[i]) - 23;
  if (n > 8 || i + n > b.length) return null;
  const mask = 0xff >> n;
  let v = id ? b[i] : b[i] & mask, ones = (b[i] & mask) === mask;
  for (let k = 1; k < n; k++) { v = v * 256 + b[i + k]; ones &&= b[i + k] === 0xff; }
  return { v, n, unknown: !id && ones };
}

/** The content of the first element with this id between `from` and `to`. An element of unknown size runs to the end. */
function element(b: Buffer, want: number, from: number, to: number): [number, number] | null {
  for (let i = from; i < to;) {
    const id = vint(b, i, true), size = id && vint(b, i + id.n, false);
    if (!id || !size) return null;
    const start = i + id.n + size.n, end = size.unknown ? to : Math.min(to, start + size.v);
    if (id.v === want) return [start, end];
    i = end;
  }
  return null;
}

function webmSeconds(b: Buffer): number | null {
  const segment = element(b, 0x18538067, 0, b.length);
  const info = segment && element(b, 0x1549a966, segment[0], segment[1]);
  if (!info) return null;
  const d = element(b, 0x4489, info[0], info[1]), s = element(b, 0x2ad7b1, info[0], info[1]);
  if (!d || ![4, 8].includes(d[1] - d[0])) return null;
  const ticks = d[1] - d[0] === 4 ? b.readFloatBE(d[0]) : b.readDoubleBE(d[0]);
  let scale = 1_000_000;
  if (s) { scale = 0; for (let i = s[0]; i < s[1]; i++) scale = scale * 256 + b[i]; }
  return ticks > 0 && Number.isFinite(ticks) && scale > 0 ? (ticks * scale) / 1e9 : null;
}

export function videoSeconds(data: Buffer, mime: string): number | null {
  try { return mime === "video/webm" ? webmSeconds(data) : mp4Seconds(data); } catch { return null; }
}
