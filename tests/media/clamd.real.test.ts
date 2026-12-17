import { describe, expect, it } from "vitest";
import { ClamdScanner, clamdInstream, parseClamdAddress } from "../../server/media/clamd";

/**
 * The clamd adapter against a REAL ClamAV daemon (S-258). Skipped unless MEDIA_TEST_CLAMD_ADDR (host:port of a clamd you started yourself, for example
 * the clamav/clamav container on 127.0.0.1) is set. Skipped is not passed. The "virus" is the EICAR test string, which every antivirus engine reports and
 * which does no harm; it is put together here from pieces so the repository never holds the whole string.
 */
const addr = process.env.MEDIA_TEST_CLAMD_ADDR;
const eicar = (): Buffer => Buffer.from(["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS", "-TEST-FILE!$H+H*"].join(""), "latin1");
const jpeg = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"), Buffer.alloc(2000, 7), Buffer.from([0xff, 0xd9])]);

describe.skipIf(!addr)("clamd INSTREAM against a real ClamAV daemon (S-258) @E2E-715", () => {
  const a = () => parseClamdAddress(addr!)!;

  it("passes ordinary bytes and reports the EICAR test string as infected", async () => {
    expect(await clamdInstream(jpeg(), a(), 30_000)).toEqual({ ok: true });
    const bad = await clamdInstream(eicar(), a(), 30_000);
    expect(bad.ok).toBe(false);
    expect(bad.reason).toBe("virus_found"); // generic on purpose: the signature name is not handed to the uploader
  });

  it("the scanner object refuses an infected upload that is dressed as a picture, and passes a clean one", async () => {
    const s = new ClamdScanner(a(), 30_000);
    expect((await s.scan(jpeg(), { kind: "photo", mime: "image/jpeg" })).ok).toBe(true);
    const hidden = Buffer.concat([jpeg().subarray(0, 2000), eicar(), jpeg().subarray(2000)]);
    expect((await s.scan(hidden, { kind: "photo", mime: "image/jpeg" })).ok).toBe(false);
  });

  it("fails closed when no daemon answers", async () => {
    await expect(clamdInstream(jpeg(), { host: "127.0.0.1", port: 9 }, 2_000)).rejects.toThrow();
  });
});
