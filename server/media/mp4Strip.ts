/**
 * Metadata removal for MP4-family files (S-258): video/mp4, audio/mp4 and video/quicktime. Phones write the place a clip was recorded, the device
 * and the owner's words into `udta`, `meta` and `uuid` (XMP) boxes. Each such box is renamed `free` and its content zeroed. No byte moves, so the
 * offsets the player uses to find the sound and picture stay right. Not covered: timed metadata tracks inside the media data, and WebM tags.
 */
import { MediaError } from "../civic/issues/media";

const DROP = new Set(["udta", "meta", "uuid"]);
/** Boxes whose content is more boxes, on the way to where metadata is kept. */
const INSIDE = new Set(["moov", "trak", "mdia", "minf", "moof", "traf"]);

export function stripMp4(data: Buffer): Buffer {
  let out: Buffer | null = null; // copied only when there is something to remove
  const corrupt = (): never => { throw new MediaError(422, "corrupt MP4"); };
  const walk = (from: number, to: number): void => {
    let i = from;
    while (i < to) {
      if (i + 8 > to) { if (data.subarray(i, to).some((b) => b !== 0)) corrupt(); return; } // QuickTime ends some lists with four zero bytes
      let size = data.readUInt32BE(i), head = 8;
      const type = data.toString("latin1", i + 4, i + 8);
      if (size === 1) {
        if (i + 16 > to) corrupt();
        size = Number(data.readBigUInt64BE(i + 8)); head = 16;
      } else if (size === 0) size = to - i; // runs to the end
      if (size < head || size > to - i) corrupt();
      if (DROP.has(type)) {
        out ??= Buffer.from(data);
        out.write("free", i + 4, "latin1");
        out.fill(0, i + head, i + size);
      } else if (INSIDE.has(type)) walk(i + head, i + size);
      i += size;
    }
  };
  walk(0, data.length);
  return out ?? data;
}
