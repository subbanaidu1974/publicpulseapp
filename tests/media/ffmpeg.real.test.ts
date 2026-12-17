import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planCommands, POSTER_NAME, PLAYLIST_NAME, RENDITIONS } from "../../server/media/transcode/args";
import { FfmpegTranscoder } from "../../server/media/transcode/transcoder";

/**
 * The ffmpeg argument lists of the video pipeline (S-260) against a REAL ffmpeg. No ffmpeg is installed or approved on this machine, so this file is
 * SKIPPED unless FFMPEG_PATH (an absolute path to an ffmpeg program the owner approved) is set. Skipped is not passed. Run for real on 2026-12-16 with ffmpeg 9.0.2.
 * The input is made by that same ffmpeg from its built-in test pattern (2 seconds, 320x240, with a tone): an invented clip, no real person.
 */
const bin = process.env.FFMPEG_PATH;
describe.skipIf(!bin)("the ffmpeg arguments run against a real ffmpeg (S-260) @E2E-544", () => {
  let dir = "", input = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ffmpeg-"));
    input = path.join(dir, "sample-input.mp4");
    execFileSync(bin!, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", input], { timeout: 120_000 });
  });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("makes both renditions as HLS playlists with segments, and a JPEG poster", async () => {
    const out = path.join(dir, "out");
    await new FfmpegTranscoder(bin!, { timeoutMs: 300_000 }).run(input, out, { maxSeconds: 10 });
    for (const r of RENDITIONS) {
      const list = fs.readFileSync(path.join(out, r.label, PLAYLIST_NAME), "latin1");
      expect(list.startsWith("#EXTM3U"), r.label).toBe(true);
      expect(list).toContain("#EXT-X-ENDLIST");
      expect(fs.readdirSync(path.join(out, r.label)).filter((f) => /^seg\d{5}\.ts$/.test(f)).length, r.label).toBeGreaterThan(0);
    }
    const poster = fs.readFileSync(path.join(out, POSTER_NAME));
    expect([poster[0], poster[1]]).toEqual([0xff, 0xd8]);
  }, 300_000);

  it("plans exactly one command per rendition plus the poster, none of which holds a shell metacharacter from outside", () => {
    const cmds = planCommands(input, path.join(dir, "out2"));
    expect(cmds.map((c) => c.name)).toEqual(["360p", "720p", "poster"]);
    for (const c of cmds) expect(c.args.join("\n")).not.toMatch(/[;&|`$]/);
  });
});
