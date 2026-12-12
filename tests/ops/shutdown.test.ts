import http from "node:http";
import { describe, expect, it } from "vitest";
import { installGracefulShutdown } from "../../server/shutdown";

describe("graceful shutdown (S-275)", () => {
  it("finishes a request in flight, then exits 0; a second signal is ignored", async () => {
    let finish!: () => void;
    const server = http.createServer((_q, res) => { finish = () => res.end("done"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const codes: number[] = [];
    const exited = new Promise<void>((r) => { (globalThis as { _r?: () => void })._r = r; });
    const stop = installGracefulShutdown(server, { timeoutMs: 5000, exit: (c) => { codes.push(c); (globalThis as { _r?: () => void })._r!(); } });
    const body = new Promise<string>((resolve, reject) => http.get({ port, host: "127.0.0.1", agent: false }, (res) => { let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => resolve(s)); }).on("error", reject));
    await new Promise((r) => setTimeout(r, 100));
    stop("SIGTERM"); stop("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
    expect(codes).toEqual([]);          // still waiting for the request
    finish();
    expect(await body).toBe("done");
    await exited;
    expect(codes).toEqual([0]);
  });
  it("cuts what is left after the timeout and exits 1", async () => {
    const server = http.createServer(() => undefined);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const codes: number[] = [];
    const exited = new Promise<void>((r) => { (globalThis as { _r2?: () => void })._r2 = r; });
    const stop = installGracefulShutdown(server, { timeoutMs: 150, exit: (c) => { codes.push(c); (globalThis as { _r2?: () => void })._r2!(); } });
    http.get({ port, host: "127.0.0.1", agent: false }).on("error", () => undefined);
    await new Promise((r) => setTimeout(r, 50));
    stop("SIGTERM");
    await exited;
    expect(codes[0]).toBe(1);
  });
});
