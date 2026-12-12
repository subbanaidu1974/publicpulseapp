/**
 * A scanner simulator for the media service (S-258). It plugs in through the existing `MediaScanner` interface (`setMediaScanner`), so the same
 * code path as a real scanner is exercised. The "virus" is a harmless marker string, in the spirit of the EICAR test file: no real malware.
 * It is NOT a virus scanner and must not be mistaken for one; a real scanner (a managed service or a self-run engine) is S-257 / S-246.
 */
import type { MediaScanner, ScanVerdict } from "../issues/media";

export const SIM_INFECTED_MARKER = "PP-SIMULATED-INFECTED-FILE-TEST-MARKER";

export type ScannerMode = "normal" | "down";

export class SimulatedScanner implements MediaScanner {
  name = "simulated";
  mode: ScannerMode = "normal";
  /** How many files were looked at (no content is kept). */
  scanned = 0;
  async scan(data: Buffer): Promise<ScanVerdict> {
    if (this.mode === "down") throw new Error("simulated scanner is unavailable");
    this.scanned++;
    return data.includes(SIM_INFECTED_MARKER) ? { ok: false, reason: "simulated_marker" } : { ok: true };
  }
}
