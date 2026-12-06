// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONVERT_DEFAULTS, ConvertError, reencodeToJpeg, toJpeg } from "../../src/lib/mediaConvert";

const blob = (n: number, name = "p.jpg", type = "image/jpeg") => Object.assign(new Blob([new Uint8Array(n)], { type }), { name });
const fakeBitmap = (w = 4000, h = 3000) => ({ width: w, height: h, close: vi.fn() });
const ctx2d = () => ({ fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() });
/** an OffscreenCanvas whose encoded size per call comes from `sizes` */
function offscreen(sizes: number[], withContext = true) {
  const calls: Array<{ w: number; h: number; quality: number }> = [];
  class OC {
    constructor(public w: number, public h: number) {}
    getContext() { return withContext ? ctx2d() : null; }
    async convertToBlob(o: { quality: number }) { calls.push({ w: this.w, h: this.h, quality: o.quality }); return new Blob([new Uint8Array(sizes[Math.min(calls.length - 1, sizes.length - 1)])], { type: "image/jpeg" }); }
  }
  vi.stubGlobal("OffscreenCanvas", OC);
  return calls;
}

describe("client photo re-encoding (S-137)", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("@E2E-152 decodes with the EXIF orientation, scales the longer side and returns a JPEG under the limit", async () => {
    const bmp = fakeBitmap();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => bmp));
    const calls = offscreen([100]);
    const out = await reencodeToJpeg(blob(10), { maxSide: 1000, quality: 0.8, maxBytes: 1000 });
    expect(out.type).toBe("image/jpeg");
    expect(calls).toEqual([{ w: 1000, h: 750, quality: 0.8 }]);
    expect(bmp.close).toHaveBeenCalled();
    expect(toJpeg).toBe(reencodeToJpeg);
    expect(CONVERT_DEFAULTS.maxBytes).toBeGreaterThan(0);
  });

  it("@E2E-152 steps quality down, then the size, until the file fits, and gives up after five tries", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => fakeBitmap(2000, 1000)));
    const calls = offscreen([900, 900, 50]);
    await reencodeToJpeg(blob(10), { maxSide: 2000, quality: 0.6, maxBytes: 100 });
    expect(calls.map((c) => c.quality)).toEqual([0.6, 0.5, 0.5]);
    expect(calls[2].w).toBe(1500);
    offscreen([900]);
    await expect(reencodeToJpeg(blob(10), { maxBytes: 100 })).rejects.toMatchObject({ code: "too_large" });
  });

  it("@E2E-152 falls back to an <img> when createImageBitmap fails, and to a <canvas> when there is no OffscreenCanvas", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("no"); }));
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
    class Img { naturalWidth = 800; naturalHeight = 600; onload: () => void = () => {}; onerror: () => void = () => {}; set src(_v: string) { queueMicrotask(() => this.onload()); } }
    vi.stubGlobal("Image", Img);
    vi.stubGlobal("OffscreenCanvas", undefined);
    const canvas = { width: 0, height: 0, getContext: () => ctx2d(), toBlob: (cb: (b: Blob | null) => void, type: string) => cb(new Blob([new Uint8Array(20)], { type })) };
    vi.spyOn(document, "createElement").mockReturnValue(canvas as unknown as HTMLCanvasElement);
    const out = await reencodeToJpeg(blob(10), { maxSide: 400, maxBytes: 1000 });
    expect(out.size).toBe(20);
    expect(canvas.width).toBe(400);
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("@E2E-152 uses the <canvas> when the OffscreenCanvas has no context or throws", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => fakeBitmap(100, 100)));
    const canvas = { width: 0, height: 0, getContext: () => ctx2d(), toBlob: (cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array(5)])) };
    vi.spyOn(document, "createElement").mockReturnValue(canvas as unknown as HTMLCanvasElement);
    offscreen([1], false);
    expect((await reencodeToJpeg(blob(1), { maxBytes: 100 })).size).toBe(5);
    vi.stubGlobal("OffscreenCanvas", class { constructor() { throw new Error("no"); } });
    expect((await reencodeToJpeg(blob(1), { maxBytes: 100 })).size).toBe(5);
  });

  it("@E2E-152 reports decode_failed when the encoder gives nothing, and says so when it cannot decode a HEIC", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => fakeBitmap(10, 10)));
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.spyOn(document, "createElement").mockReturnValue({ width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement);
    await expect(reencodeToJpeg(blob(1))).rejects.toMatchObject({ code: "decode_failed" });
    vi.restoreAllMocks();

    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("no"); }));
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
    class Bad { onload: () => void = () => {}; onerror: () => void = () => {}; set src(_v: string) { queueMicrotask(() => this.onerror()); } }
    vi.stubGlobal("Image", Bad);
    const e1 = await reencodeToJpeg(blob(1, "x.heic", "image/heic")).catch((e) => e);
    expect(e1).toBeInstanceOf(ConvertError);
    expect(e1.code).toBe("convert_on_client");
    expect((await reencodeToJpeg(blob(1, "x.png", "image/png")).catch((e) => e)).code).toBe("decode_failed");
  });

  it("@E2E-152 works when the browser has no createImageBitmap at all", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
    class Img { naturalWidth = 10; naturalHeight = 10; onload: () => void = () => {}; onerror: () => void = () => {}; set src(_v: string) { queueMicrotask(() => this.onload()); } }
    vi.stubGlobal("Image", Img);
    offscreen([5]);
    expect((await reencodeToJpeg(blob(1), { maxBytes: 100 })).size).toBe(5);
  });
});
