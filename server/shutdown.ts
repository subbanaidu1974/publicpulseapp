/**
 * Graceful shutdown (S-275). On SIGTERM or SIGINT the listener stops accepting connections, requests in flight finish, idle keep-alive
 * connections are closed, and the process exits 0; after `timeoutMs` whatever is left is cut and it exits 1. Without this a container's PID 1
 * ignores SIGTERM and is killed after the stop grace period, dropping requests during a rolling deploy.
 */
import type { Server } from "node:http";

export interface ShutdownOptions { timeoutMs?: number; exit?: (code: number) => void; onDrain?: () => void; log?: (msg: string) => void }

export function installGracefulShutdown(server: Server, opts: ShutdownOptions = {}): (signal: string) => void {
  const timeoutMs = opts.timeoutMs ?? 25_000, exit = opts.exit ?? ((c: number) => process.exit(c)), say = opts.log ?? (() => undefined);
  let draining = false;
  const stop = (signal: string): void => {
    if (draining) return;
    draining = true;
    say(`${signal} received: draining`);
    opts.onDrain?.();
    const timer = setTimeout(() => { server.closeAllConnections?.(); exit(1); }, timeoutMs);
    timer.unref?.();
    server.close(() => { clearTimeout(timer); exit(0); });
    server.closeIdleConnections?.();
    // keep-alive connections that go idle after the first sweep
    const sweep = setInterval(() => server.closeIdleConnections?.(), 500);
    sweep.unref?.();
  };
  if (!opts.exit) for (const s of ["SIGTERM", "SIGINT"] as const) process.once(s, () => stop(s));
  return stop;
}
