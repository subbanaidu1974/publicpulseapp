import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseArgs, smokeRunArgs, streamImage } from "../../scripts/release-image.mjs";

describe("smoke test container", () => {
  it("keeps the People Pulse values by default", () => {
    const args = smokeRunArgs("n", 5000, "img:1");
    expect(args.slice(0, 8)).toEqual(["run", "-d", "--name", "n", "-m", "384m", "-p", "127.0.0.1:5000:3000"]);
    expect(args).toEqual(expect.arrayContaining(["NODE_ENV=staging", "PORT=3000", "SERVE_BUILT=1", "CIVIC_ALLOW_DEMO=1", "TRUST_PROXY=1", "APP_URL=https://teluguvoter.com"]));
    expect(args.filter((a) => /^CIVIC_(DEV_MASTER|BACKUP)_KEY=[0-9a-f]{64}$/.test(a))).toHaveLength(2);
    expect(args.at(-1)).toBe("img:1");
  });
  it("takes another app's values", () => {
    const args = smokeRunArgs("n", 5000, "img", { containerPort: "8080", memory: "128m", env: [["A", "x=y"]], secrets: [] });
    expect(args).toEqual(["run", "-d", "--name", "n", "-m", "128m", "-p", "127.0.0.1:5000:8080", "-e", "A=x=y", "img"]);
  });
});

describe("sending an image over ssh", () => {
  const child = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), killed: false, kill() { this.killed = true; this.emit("close", null); } });
  const start = () => {
    const save = child();
    const remote = child();
    const result = streamImage("img", ["host", "cmd"], ((cmd: string) => (cmd === "docker" ? save : remote)) as never);
    return { save, remote, result };
  };
  it("reports both exit codes", async () => {
    const { save, remote, result } = start();
    save.emit("close", 1);
    remote.emit("close", 0);
    expect(await result).toEqual({ save: 1, remote: 0 });
  });
  it("stops docker save when ssh fails first", async () => {
    const { save, remote, result } = start();
    remote.emit("close", 255);
    expect(await result).toEqual({ save: null, remote: 255 });
    expect(save.killed).toBe(true);
  });
});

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
