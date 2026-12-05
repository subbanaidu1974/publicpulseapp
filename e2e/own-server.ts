import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestType } from '@playwright/test';
import { freePort, startServer, type Instance } from './degraded-helpers';
import { serverEnv } from './server-env';

/**
 * A private server (own port, database and count-day directory) for a spec file whose actions change what EVERY user of a server sees:
 * an open broadcast poll blocks all signed-in people, a live video or channel appears for everyone, a count-day snapshot replaces the previous
 * one. On the shared server such a spec breaks whatever happens to run beside it. Call once at the top of the file, before other hooks.
 * `baseURL`, `page`, `request` and `browser.newContext()` then all point at the private server.
 */
export function useOwnServer<T extends { baseURL?: string }, W extends object>(test: TestType<T, W>): { countdayDir: string } {
  const own = { countdayDir: '' };
  let dir = '';
  let server: Instance | undefined;
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civic-e2e-own-'));
    own.countdayDir = path.join(dir, 'countday');
    const lexicon = path.join(dir, 'moderation-lexicon.json');
    fs.copyFileSync(path.resolve('data/civic/moderation-lexicon.json'), lexicon);
    const port = await freePort();
    server = await startServer(port, serverEnv(port, { civicDb: path.join(dir, 'civic.db'), lexicon, countdayDir: own.countdayDir }, process.env.E2E_BUILT === '1'));
  });
  test.afterAll(async () => {
    await server?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring in the first argument
  test.use({ baseURL: async ({}, provide: (url: string) => Promise<void>) => { await provide(server!.url); } } as never);
  return own;
}
