/**
 * ffmpeg command lines for the video pipeline (S-260), built from a FIXED set of presets. Nothing a user typed (a title, a file name) ever reaches
 * the command line: the only variable parts are two paths this server made itself, and they are checked here. The process is started without a
 * shell (execFile), so there is no quoting to get wrong; the checks keep a path from being read as an option and keep ffmpeg to local files.
 *
 * NOT VERIFIED against a real ffmpeg: none is installed on the development machine and none may be downloaded without the owner's approval.
 * The tests prove the shape of the arguments (and that nothing unsafe passes), not that a real encode succeeds.
 */
import path from "node:path";

export interface RenditionPreset {
  /** Name of the rendition and of its folder in the output, e.g. "360p". */
  label: "360p" | "720p";
  width: number;
  height: number;
  videoKbps: number;
  audioKbps: number;
  /** x264 constant rate factor: lower is better quality and larger. */
  crf: number;
}

/** The two renditions of the design (docs/backend/MEDIA_STORAGE.md section 3). The bit rates are proposals for the owner, not measured. */
export const RENDITIONS: readonly RenditionPreset[] = [
  { label: "360p", width: 640, height: 360, videoKbps: 800, audioKbps: 96, crf: 28 },
  { label: "720p", width: 1280, height: 720, videoKbps: 2500, audioKbps: 128, crf: 24 },
];

export const HLS_SEGMENT_SECONDS = 6;
export const POSTER_NAME = "poster.jpg";
export const PLAYLIST_NAME = "index.m3u8";
export const segmentPattern = "seg%05d.ts";

/** A path made by this server: absolute, no NUL or line break, and never something ffmpeg could take for an option or a URL. */
export function safePath(p: string, what: string): string {
  if (typeof p !== "string" || !path.isAbsolute(p) || /[\0\r\n]/.test(p) || p.startsWith("-")) throw new Error(`unsafe ${what} path`);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(p)) throw new Error(`unsafe ${what} path`);
  return p;
}

/** Options that apply to every run: no questions asked, no network, no protocol other than plain files. */
const GLOBAL = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
const INPUT_ONLY_FILES = ["-protocol_whitelist", "file"];

export interface RunLimits {
  /** Stop reading the input after this many seconds (a guard against a very long file). */
  maxSeconds?: number;
}

const limit = (l: RunLimits): string[] => {
  if (l.maxSeconds === undefined) return [];
  if (!Number.isInteger(l.maxSeconds) || l.maxSeconds < 1 || l.maxSeconds > 86_400) throw new Error("maxSeconds must be a whole number of seconds from 1 to 86400");
  return ["-t", String(l.maxSeconds)];
};

/** One HLS rendition: video scaled to the preset height (width follows, rounded to an even number), AAC audio when the file has any. */
export function hlsArgs(input: string, outDir: string, preset: RenditionPreset, limits: RunLimits = {}): string[] {
  const inp = safePath(input, "input"), out = safePath(outDir, "output");
  const dir = path.join(out, preset.label);
  return [
    ...GLOBAL, ...INPUT_ONLY_FILES, "-i", inp, ...limit(limits),
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:${preset.height}`,
    "-c:v", "libx264", "-profile:v", "main", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", String(preset.crf),
    "-maxrate", `${preset.videoKbps}k`, "-bufsize", `${preset.videoKbps * 2}k`,
    "-g", String(HLS_SEGMENT_SECONDS * 25), "-sc_threshold", "0",
    "-c:a", "aac", "-b:a", `${preset.audioKbps}k`, "-ac", "2",
    "-map_metadata", "-1", "-sn", "-dn",
    "-f", "hls", "-hls_time", String(HLS_SEGMENT_SECONDS), "-hls_playlist_type", "vod",
    "-hls_segment_filename", path.join(dir, segmentPattern),
    path.join(dir, PLAYLIST_NAME),
  ];
}

/** One JPEG frame taken a second into the video (earlier if the file is shorter), scaled like the 360p rendition. */
export function posterArgs(input: string, outDir: string): string[] {
  const inp = safePath(input, "input"), out = safePath(outDir, "output");
  return [
    ...GLOBAL, ...INPUT_ONLY_FILES, "-ss", "1", "-i", inp, "-map", "0:v:0", "-frames:v", "1",
    "-vf", "scale=-2:360", "-q:v", "4", "-map_metadata", "-1", path.join(out, POSTER_NAME),
  ];
}

/** Every command a full run needs, in order. */
export function planCommands(input: string, outDir: string, limits: RunLimits = {}): { name: string; args: string[] }[] {
  return [...RENDITIONS.map((p) => ({ name: p.label, args: hlsArgs(input, outDir, p, limits) })), { name: "poster", args: posterArgs(input, outDir) }];
}
