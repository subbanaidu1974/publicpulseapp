import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TARGETS, recordFileName, renderRecord } from "../../deploy/mysql/drills/drill-record.mjs";

/**
 * Restore rehearsal records and the second place (S-273). E2E-514: the record of a timed rehearsal is headed SIMULATED, measured against D6, and
 * says what it does not prove. E2E-515: a dump and a log are shipped by deploy/mysql/copy-hook-s3.sh to a MinIO on THIS machine, fetched back into
 * an empty folder by deploy/mysql/drills/s3-fetch.sh and found identical; skipped when no S3 server is configured (MEDIA_TEST_S3_ENDPOINT, as the
 * object-store tests of CI). This proves the scripts, not that a copy exists off this server.
 */
const root = path.resolve(import.meta.dirname, "..", "..");
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" ? (fs.existsSync(gitBash) ? gitBash : null) : "bash";
const posix = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1") : p);

describe("timed restore rehearsal record @E2E-514", () => {
  const at = "2026-12-15T10:00:00.000Z";
  it("is headed SIMULATED in its heading and file name, compares with the proposed targets, and leaves the signature empty", () => {
    const md = renderRecord({ lost: 229, recovery: 121, place: "minio", shipEvery: 240, rows: 100000, at });
    expect(md.split("\n")[0]).toMatch(/^# SIMULATED /);
    expect(recordFileName(at)).toMatch(/^RESTORE-REHEARSAL-SIMULATED-/);
    expect(md).toContain(`| changes lost (s) | ${TARGETS.lostSeconds} | 229 | met |`);
    expect(md).toContain(`| loss to a user signed in (s) | ${TARGETS.recoverySeconds} | 121 | met |`);
    expect(md).toMatch(/NOT a copy held off this server/);
    expect(md).toMatch(/\nData owner \(name\): \n\nSignature: \n\nDate: \n/);
  });
  it("says NOT MET when a target is missed, and refuses a value that is not a number of seconds", () => {
    expect(renderRecord({ lost: 301, recovery: 10, place: "local-folder", shipEvery: 240, rows: undefined, at })).toContain("| 301 | NOT MET |");
    expect(renderRecord({ lost: 1, recovery: 3601, place: "local-folder", shipEvery: 240, rows: undefined, at })).toContain("| 3601 | NOT MET |");
    expect(() => renderRecord({ lost: "soon", recovery: 1, place: "minio", shipEvery: 240, rows: undefined, at })).toThrow(/seconds/);
    expect(() => renderRecord({ lost: 1, recovery: 1, place: "s3-in-india", shipEvery: 240, rows: undefined, at })).toThrow(/place/);
  });
  it.skipIf(!process.env.DRILL_RECORD_FILE)("the record made by a real rehearsal run on this machine is headed SIMULATED and within the targets", () => {
    const md = fs.readFileSync(process.env.DRILL_RECORD_FILE!, "utf8");
    expect(md.split("\n")[0]).toMatch(/^# SIMULATED /);
    expect(path.basename(process.env.DRILL_RECORD_FILE!)).toMatch(/SIMULATED/);
    expect(md).not.toContain("NOT MET");
  });
});

const ENDPOINT = process.env.MEDIA_TEST_S3_ENDPOINT, ACCESS = process.env.MEDIA_TEST_S3_ACCESS_KEY_ID, SECRET = process.env.MEDIA_TEST_S3_SECRET_ACCESS_KEY;
const curlMajor = (() => { const r = spawnSync("curl", ["--version"], { encoding: "utf8" }); return Number(/^curl (\d+)\./.exec(r.stdout ?? "")?.[1] ?? 0); })();

describe.skipIf(!bash || !ENDPOINT || !ACCESS || !SECRET || curlMajor < 8)("ship to a local MinIO and fetch back @E2E-515", { timeout: 120_000 }, () => {
  it("a dump and a binary log go through copy-hook-s3.sh and come back byte for byte through s3-fetch.sh; the fetch refuses a folder that is not empty", () => {
    const bucket = "pp-drill-" + crypto.randomBytes(4).toString("hex");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-s3drill-"));
    const env = { ...process.env, S3_COPY_ENDPOINT: ENDPOINT!, S3_COPY_BUCKET: bucket, S3_COPY_PREFIX: "drill/", S3_COPY_REGION: "us-east-1", S3_COPY_ACCESS_KEY: ACCESS!, S3_COPY_SECRET_KEY: SECRET! };
    const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const s3 = (...a: string[]) => spawnSync("curl", ["--silent", "--show-error", "--user", `${ACCESS}:${SECRET}`, "--aws-sigv4", "aws:amz:us-east-1:s3", "-H", `x-amz-content-sha256: ${EMPTY}`, ...a], { encoding: "utf8" });
    try {
      expect(s3("--fail", "-X", "PUT", `${ENDPOINT}/${bucket}`).status).toBe(0);
      const out = path.join(dir, "out");
      fs.mkdirSync(out);
      const files: Record<string, Buffer> = { "pp-20261215T100000Z.sql.gz.enc": crypto.randomBytes(5000), "pp-binlog-1-bin.000007.gz.enc": crypto.randomBytes(3000) };
      for (const [name, bytes] of Object.entries(files)) {
        fs.writeFileSync(path.join(out, name), bytes);
        const r = spawnSync(bash!, [posix(path.join(root, "deploy/mysql/copy-hook-s3.sh")), posix(path.join(out, name))], { encoding: "utf8", env });
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toMatch(/is in bucket/);
      }
      const back = path.join(dir, "back");
      const f = spawnSync(bash!, [posix(path.join(root, "deploy/mysql/drills/s3-fetch.sh")), posix(back)], { encoding: "utf8", env });
      expect(f.status, f.stderr).toBe(0);
      expect(fs.readdirSync(back).sort()).toEqual(Object.keys(files).sort());
      for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(path.join(back, name)).equals(bytes)).toBe(true);
      const again = spawnSync(bash!, [posix(path.join(root, "deploy/mysql/drills/s3-fetch.sh")), posix(back)], { encoding: "utf8", env });
      expect(again.status).toBe(1);
      expect(again.stderr).toMatch(/is not empty/);
    } finally {
      for (const name of ["pp-20261215T100000Z.sql.gz.enc", "pp-binlog-1-bin.000007.gz.enc"]) s3("-X", "DELETE", `${ENDPOINT}/${bucket}/drill/${name}`);
      s3("-X", "DELETE", `${ENDPOINT}/${bucket}`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
