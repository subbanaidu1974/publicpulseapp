import { describe, expect, it } from "vitest";
import { parseArgs } from "../../scripts/release-image.mjs";

describe("release-image argument rules", () => {
  it("defaults to a push to the registry from origin/main", () => {
    expect(parseArgs([])).toMatchObject({ push: true, transport: "registry", ref: "origin/main" });
  });
  it("allows a rehearsal", () => {
    expect(parseArgs(["--no-push"]).push).toBe(false);
  });
  it("refuses unknown flags, odd image names and an ssh transport without a target", () => {
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown argument/);
    expect(() => parseArgs(["--image", "Bad Name"])).toThrow(/unusable image/);
    expect(() => parseArgs(["--ref", "-x"])).toThrow();
    expect(() => parseArgs(["--transport", "ssh"])).toThrow(/--ssh user@host/);
    expect(parseArgs(["--transport", "ssh", "--ssh", "root@example.com"]).ssh).toBe("root@example.com");
  });
});
