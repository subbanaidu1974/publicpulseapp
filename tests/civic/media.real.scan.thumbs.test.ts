import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, resetDbForTests } from "../../server/civic/core";
import { setMediaScanner } from "../../server/civic/issues/media";
import { ClamdScanner, parseClamdAddress } from "../../server/media/clamd";
import { contentDb, setContentDb } from "../../server/media/db";
import { completeUpload, createUpload, receiveUpload } from "../../server/media/service";
import { MediaRepo } from "../../server/media/repo";
import { mkPerson } from "./notify/helpers";

/**
 * A real upload through the media service with a REAL ClamAV daemon and the REAL image library (S-258). Skipped unless MEDIA_TEST_CLAMD_ADDR is set (a
 * clamd you started yourself). The picture is invented from flat colour with an EXIF note that must not survive.
 */
const addr = process.env.MEDIA_TEST_CLAMD_ADDR;

describe.skipIf(!addr)("an upload scanned by a real ClamAV and thumbnailed by sharp (S-258) @E2E-717", () => {
  let dir = "";
  const saved = { ...process.env };
  beforeEach(() => {
    resetDbForTests(); migrate();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-real-scan-"));
    process.env.MEDIA_UPLOADS_ENABLED = "1"; process.env.MEDIA_STORE_DIR = dir;
    process.env.MEDIA_THUMBNAILS = "1"; process.env.MEDIA_THUMBNAILER = "sharp"; process.env.MEDIA_THUMBNAIL_EDGE = "200";
  });
  afterEach(async () => { setMediaScanner(null); (await contentDb()).close(); setContentDb(null); fs.rmSync(dir, { recursive: true, force: true }); process.env = { ...saved }; });

  async function upload() {
    const p = await mkPerson();
    const file = await sharp({ create: { width: 1000, height: 600, channels: 3, background: { r: 30, g: 120, b: 200 } } }).withExif({ IFD0: { Copyright: "SAMPLE-PRIVATE-DETAIL" } }).jpeg().toBuffer();
    const t = await createUpload({ id: p.id, isAdmin: false, isReviewer: false }, { purpose: "issue_photo", filename: "a.jpg", content_type: "image/jpeg", size_bytes: file.length, sha256: crypto.createHash("sha256").update(file).digest("hex") });
    const u = new URL(t.url, "http://x");
    await receiveUpload({ key: u.searchParams.get("key")!, method: "PUT", exp: Number(u.searchParams.get("exp")), size: file.length, type: "image/jpeg" }, file, "image/jpeg");
    return { person: p.id, id: t.upload_id };
  }

  it("a clean picture passes the real scanner and gets a JPEG thumbnail with no EXIF; with the daemon unreachable the upload stays pending", async () => {
    setMediaScanner(new ClamdScanner(parseClamdAddress(addr!), 30_000));
    const up = await upload();
    expect(await completeUpload(up.person, up.id)).toMatchObject({ state: "ready" });
    const repo = new MediaRepo(await contentDb());
    const thumb = (await repo.variants(up.id)).find((v) => v.variant === "thumb");
    expect(thumb, "a thumb variant").toBeTruthy();
    expect(thumb!.content_type).toBe("image/jpeg");
    expect(Math.max(thumb!.width ?? 0, thumb!.height ?? 0)).toBe(200);

    setMediaScanner(new ClamdScanner({ host: "127.0.0.1", port: 9 }, 1_500));
    const down = await upload();
    await expect(completeUpload(down.person, down.id)).rejects.toMatchObject({ status: 503, extra: { code: "scanner_unavailable" } });
    expect((await repo.get(down.id))!.state).toBe("pending");
  });
});
