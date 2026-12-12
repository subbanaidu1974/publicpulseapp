import { describe, expect, it } from "vitest";
import { exitCode, PROPOSED_P95_MS, type HotResult } from "../../scripts/load/civic-hot";

/** S-271: the civic load smoke fails only on 5xx, connection errors or timeouts, never on the (proposed, not agreed) p95. */
const res = (over: Partial<HotResult["stats"]> = {}, ok = true, within = true): HotResult => ({
  path: "/x", ok, withinProposedBudget: within,
  stats: { requests: 100, rps: 50, p50: 5, p95: 10, p99: 20, max: 30, status: { "200": 100 }, errorKinds: {}, errors: 0, timeouts: 0, non2xx: 0, fiveXX: 0, seconds: 2, ...over },
});

describe("civic load smoke exit code (S-271)", () => {
  it("exits 0 when every path is ok", () => { expect(exitCode([res(), res()])).toBe(0); });
  it("exits 0 even when p95 is far over the proposed budget", () => {
    expect(exitCode([res({ p95: PROPOSED_P95_MS * 20 }, true, false)])).toBe(0);
  });
  it("exits 1 when any path has a 5xx, a connection error or a timeout", () => {
    expect(exitCode([res(), res({ fiveXX: 1 }, false)])).toBe(1);
    expect(exitCode([res({ errors: 1 }, false)])).toBe(1);
    expect(exitCode([res({ timeouts: 1 }, false)])).toBe(1);
  });
});
