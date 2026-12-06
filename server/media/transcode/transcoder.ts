/**
 * The transcoder behind the video pipeline (S-260). `Transcoder` is the only thing the queue knows: it turns one input file into HLS renditions
 * and a poster in a folder. Three things implement it:
 *
 *   FakeTranscoder    writes small marked files so the whole flow (queue, states, storage, purge) can be tested. It makes NO video and says so in every
 *                     file it writes. Refused in production.
 *   FfmpegTranscoder  runs the argument lists of args.ts through an ffmpeg program. NOT VERIFIED: no ffmpeg exists on the development machine; the
 *                     class is tested only with a stand-in program runner.
 *   (none)            the default. MEDIA_TRANSCODER is unset, nothing is processed, the original file plays (as before S-260).
 *
 * Switching on a real transcoder is the owner's decision and has a gate of its own: MEDIA_TRANSCODER=ffmpeg needs MEDIA_FFMPEG_PATH (an absolute
 * path the owner put there; the program is never searched for or downloaded).
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { planCommands, POSTER_NAME, PLAYLIST_NAME, RENDITIONS, type RunLimits } from "./args";

export interface Transcoder {
  readonly name: string;
  /** True only for a transcoder that really encodes video. */
  readonly real: boolean;
  /** Read `input` (a file this server wrote) and write `<label>/index.m3u8`, `<label>/seg00000.ts`..., and `poster.jpg` below `outDir`. */
  run(input: string, outDir: string, limits?: RunLimits): Promise<void>;
}

export class TranscodeFailed extends Error {}

/** The poster of the fake: the start and end markers of a JPEG around a minimal frame header. It is a placeholder, not a picture. */
const GREY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 10, 8, 0, 16, 0, 16, 1, 1, 0x11, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
export const FAKE_MARK = "FAKE TRANSCODE - NOT VIDEO";

/** Writes the layout of a real run, with files that cannot be mistaken for video. `failures` makes the first n runs fail (for tests of the retry). */
export class FakeTranscoder implements Transcoder {
  readonly name = "fake";
  readonly real = false;
  runs = 0;
  constructor(private o: { failures?: number; segments?: number } = {}) {}
  async run(input: string, outDir: string): Promise<void> {
    this.runs++;
    if (this.runs <= (this.o.failures ?? 0)) throw new TranscodeFailed("fake transcoder: planned failure");
    await fs.access(input);
    const n = this.o.segments ?? 2;
    for (const r of RENDITIONS) {
      const dir = path.join(outDir, r.label);
      await fs.mkdir(dir, { recursive: true });
      const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:6", "#EXT-X-PLAYLIST-TYPE:VOD", `# ${FAKE_MARK}`];
      for (let i = 0; i < n; i++) {
        const seg = `seg${String(i).padStart(5, "0")}.ts`;
        await fs.writeFile(path.join(dir, seg), `${FAKE_MARK} ${r.label} ${i}\n`);
        lines.push("#EXTINF:6.0,", seg);
      }
      lines.push("#EXT-X-ENDLIST", "");
      await fs.writeFile(path.join(dir, PLAYLIST_NAME), lines.join("\n"));
    }
    await fs.writeFile(path.join(outDir, POSTER_NAME), GREY_JPEG);
  }
}

export type RunProgram = (file: string, args: string[], opts: { timeoutMs: number }) => Promise<void>;

/** Starts a program without a shell; the exit status and the start of its error output are the only things reported. */
export const execProgram: RunProgram = (file, args, { timeoutMs }) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, _out, stderr) => {
    if (err) reject(new TranscodeFailed(`${path.basename(file)} failed: ${String(stderr || err.message).replace(/\s+/g, " ").slice(0, 160)}`));
    else resolve();
  });
});

export class FfmpegTranscoder implements Transcoder {
  readonly name = "ffmpeg";
  readonly real = true;
  constructor(private binary: string, private o: { exec?: RunProgram; timeoutMs?: number } = {}) {
    if (!path.isAbsolute(binary) || /[\0\r\n]/.test(binary)) throw new Error("MEDIA_FFMPEG_PATH must be an absolute path");
  }
  async run(input: string, outDir: string, limits: RunLimits = {}): Promise<void> {
    for (const r of RENDITIONS) await fs.mkdir(path.join(outDir, r.label), { recursive: true });
    for (const c of planCommands(input, outDir, limits)) await (this.o.exec ?? execProgram)(this.binary, c.args, { timeoutMs: this.o.timeoutMs ?? 3_600_000 });
  }
}

let configured: Transcoder | null | undefined;
/** Tests: use this transcoder (or none), or go back to reading the environment. */
export function setTranscoder(t: Transcoder | null | undefined): void { configured = t; }

export const transcoderMode = (env: NodeJS.ProcessEnv = process.env): "off" | "fake" | "ffmpeg" | "invalid" => {
  const v = (env.MEDIA_TRANSCODER ?? "").trim().toLowerCase();
  return v === "" || v === "off" ? "off" : v === "fake" || v === "ffmpeg" ? v : "invalid";
};

/** The reasons this process must not start with this configuration. */
export function transcodeProblems(env: NodeJS.ProcessEnv = process.env, production = false): string[] {
  const mode = transcoderMode(env), out: string[] = [];
  if (mode === "invalid") out.push("MEDIA_TRANSCODER must be off, fake or ffmpeg");
  if (mode === "fake" && production) out.push("MEDIA_TRANSCODER=fake in production (it writes files that are not video)");
  if (mode === "ffmpeg" && !(env.MEDIA_FFMPEG_PATH && path.isAbsolute(env.MEDIA_FFMPEG_PATH))) out.push("MEDIA_TRANSCODER=ffmpeg needs MEDIA_FFMPEG_PATH, an absolute path to the program the owner approved");
  return out;
}

/** The transcoder in use, or null (the default). A configuration that cannot work gives null, never a guess. */
export function transcoder(env: NodeJS.ProcessEnv = process.env): Transcoder | null {
  if (configured !== undefined) return configured;
  if (transcodeProblems(env).length) return null;
  const mode = transcoderMode(env);
  if (mode === "fake") return new FakeTranscoder();
  if (mode === "ffmpeg") return new FfmpegTranscoder(env.MEDIA_FFMPEG_PATH!, { timeoutMs: (Number(env.MEDIA_TRANSCODE_TIMEOUT_SECONDS) || 3600) * 1000 });
  return null;
}
