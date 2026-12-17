import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { getThumbnailer, SharpThumbnailer } from "../../server/civic/media/thumbnails";

/** The real image library (sharp) makes thumbnails of JPEG, PNG and WebP and keeps no metadata (S-258). Pictures are invented here from flat colour. */
const base = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 40, b: 40 } } });
const exif = { IFD0: { Copyright: "SAMPLE-PRIVATE-DETAIL" } };

describe("sharp thumbnails (S-258) @E2E-716", () => {
  it.each([["image/jpeg", "jpeg"], ["image/png", "png"], ["image/webp", "webp"]] as const)("%s: the longest side is at most the edge, the type is kept, and EXIF is gone", async (mime, fmt) => {
    const src = await base(1200, 800).withExif(exif)[fmt]().toBuffer();
    if (fmt !== "png") expect((await sharp(src).metadata()).exif, "the invented source carries EXIF").toBeTruthy();
    const t = await new SharpThumbnailer().make(src, mime, 320);
    expect(t).not.toBeNull();
    expect(t!.contentType).toBe(mime);
    expect(Math.max(t!.width, t!.height)).toBe(320);
    expect(t!.width).toBe(320); expect(t!.height).toBe(213);
    const meta = await sharp(t!.data).metadata();
    expect(meta.format).toBe(fmt);
    expect(meta.exif).toBeUndefined();
    expect(t!.data.toString("latin1")).not.toContain("SAMPLE-PRIVATE-DETAIL");
  });

  it("does not enlarge a small picture, refuses other types and returns null for bytes that are not a picture", async () => {
    const small = await base(100, 60).jpeg().toBuffer();
    const t = await new SharpThumbnailer().make(small, "image/jpeg", 320);
    expect([t!.width, t!.height]).toEqual([100, 60]);
    expect(await new SharpThumbnailer().make(small, "image/gif", 320)).toBeNull();
    expect(await new SharpThumbnailer().make(Buffer.from("not a picture"), "image/jpeg", 320)).toBeNull();
  });

  it("is chosen only when MEDIA_THUMBNAILS=1 and MEDIA_THUMBNAILER=sharp; the default stays the built-in PNG downscaler", () => {
    const keep = { a: process.env.MEDIA_THUMBNAILS, b: process.env.MEDIA_THUMBNAILER };
    try {
      delete process.env.MEDIA_THUMBNAILS; delete process.env.MEDIA_THUMBNAILER;
      expect(getThumbnailer()).toBeNull();
      process.env.MEDIA_THUMBNAILS = "1";
      expect(getThumbnailer()!.name).toBe("png-builtin");
      process.env.MEDIA_THUMBNAILER = "sharp";
      expect(getThumbnailer()!.name).toBe("sharp");
    } finally { for (const [k, v] of [["MEDIA_THUMBNAILS", keep.a], ["MEDIA_THUMBNAILER", keep.b]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
});
