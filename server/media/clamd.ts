/**
 * A virus scanner adapter for a clamd daemon (S-258), speaking INSTREAM over TCP or a unix socket: `zINSTREAM\0`, then chunks each preceded by
 * a 4-byte big-endian length, then a zero length. It FAILS CLOSED: only the exact answer "stream: OK" passes a file, "... FOUND" refuses it, and
 * anything else (no daemon, timeout, size limit, error, a garbled or cut-off reply) throws, which the upload paths answer with "try again later".
 * No daemon is installed or started here; tests use a fake one. clamd's StreamMaxLength must be at least the largest upload cap.
 */
import net from "node:net";
import { HeuristicScanner, type MediaKind, type MediaScanner, type ScanVerdict } from "../civic/issues/media";
import { SimulatedScanner } from "../civic/media/scannerSim";
import { heuristicWindows } from "./scan";

const CHUNK = 64 * 1024;
export interface ClamdAddress { host?: string; port?: number; path?: string }

/** `host:port` or an absolute socket path; null when it is neither. */
export function parseClamdAddress(v: string): ClamdAddress | null {
  const s = v.trim();
  if (s.startsWith("/")) return { path: s };
  const m = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/.exec(s);
  return m && Number(m[2]) > 0 && Number(m[2]) < 65536 ? { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) } : null;
}

export function clamdInstream(data: Buffer, address: ClamdAddress, timeoutMs: number): Promise<ScanVerdict> {
  return new Promise((resolve, reject) => {
    const socket = address.path ? net.connect(address.path) : net.connect(address.port!, address.host);
    let reply = "";
    let settled = false;
    const done = (v: ScanVerdict | Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (v instanceof Error) reject(v); else resolve(v);
    };
    // One deadline for the whole scan, so a daemon that dribbles cannot hold an upload for ever.
    AbortSignal.timeout(timeoutMs).addEventListener("abort", () => done(new Error("virus scanner timed out")));
    socket.on("error", () => done(new Error("virus scanner is unreachable")));
    socket.on("data", (d) => {
      reply += d.toString("utf8");
      if (reply.length > 4096) return done(new Error("virus scanner sent an unexpected reply"));
      const end = reply.indexOf("\0");
      if (end < 0) return;
      const line = reply.slice(0, end);
      if (line === "stream: OK") return done({ ok: true });
      if (/^stream: .+ FOUND$/.test(line)) return done({ ok: false, reason: "virus_found" });
      done(new Error("virus scanner could not scan the file"));
    });
    socket.on("close", () => done(new Error("virus scanner closed the connection without an answer")));
    socket.once("connect", () => {
      socket.write("zINSTREAM\0");
      for (let from = 0; from < data.length; from += CHUNK) {
        const part = data.subarray(from, from + CHUNK);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        socket.write(size);
        socket.write(part);
      }
      socket.write(Buffer.alloc(4));
    });
  });
}

/** clamd, behind the built-in checks for scripts and disguised executables (a virus engine does not look for those). Both must pass. */
export class ClamdScanner implements MediaScanner {
  name = "clamd";
  constructor(private address: ClamdAddress | null, private timeoutMs = 30_000, private first: MediaScanner = new HeuristicScanner()) {}
  async scan(data: Buffer, ctx: { kind: MediaKind; mime: string }): Promise<ScanVerdict> {
    const basic = await heuristicWindows(data, ctx, this.first);
    if (!basic.ok) return basic;
    if (!this.address) throw new Error("virus scanner address is not configured");
    return clamdInstream(data, this.address, this.timeoutMs);
  }
}

/**
 * The scanner named by MEDIA_SCANNER, for every upload path that uses the media scanner interface. Unset: null, so nothing changes (the
 * heuristic scanner). An unknown name stops the server; `clamd` with no usable address gives a scanner that refuses everything.
 */
export function scannerFromEnv(env: NodeJS.ProcessEnv = process.env): MediaScanner | null {
  const name = (env.MEDIA_SCANNER ?? "").trim();
  if (!name) return null;
  // The simulator is for tests and screen recordings: its only "virus" is a marker string. Production refuses it (router.ts, mediaProductionProblems).
  if (name === "simulated") return new SimulatedScanner(Math.min(60_000, Math.max(0, Number(env.MEDIA_SCANNER_SIM_DELAY_MS) || 0)));
  if (name !== "clamd") throw new Error("MEDIA_SCANNER must be clamd, simulated or empty");
  const timeout = Number(env.MEDIA_CLAMD_TIMEOUT_MS || 30_000);
  return new ClamdScanner(parseClamdAddress(env.MEDIA_CLAMD_ADDR ?? ""), Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000);
}
