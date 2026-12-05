import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test as base } from '@playwright/test';
import { freePort, startServer } from './degraded-helpers';
import { serverEnv } from './server-env';

export interface OwnServer { url: string; countdayDir: string }

/**
 * `test` for spec files whose actions change what EVERY user of a server sees: an open broadcast poll blocks all signed-in people, a live video
 * or channel appears for everyone, a count-day snapshot replaces the previous one. On the shared server such a spec breaks whatever happens to
 * run beside it. Import `test` from here and name the file's server at the top level: `test.use({ serverName: 'polls' })`. Each worker running
 * that file then gets a private server (own port, database and count-day directory); `baseURL`, `page`, `request` and `browser.newContext()`
 * all point at it. A different name means a different worker, so two files never share one.
 */
export const test = base.extend<object, { serverName: string; ownServer: OwnServer }>({
  serverName: ['unnamed', { scope: 'worker', option: true }],
  ownServer: [async ({ serverName }, provide) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `civic-e2e-own-${serverName}-`));
    const countdayDir = path.join(dir, 'countday');
    const lexicon = path.join(dir, 'moderation-lexicon.json');
    fs.copyFileSync(path.resolve('data/civic/moderation-lexicon.json'), lexicon);
    const port = await freePort();
    const server = await startServer(port, serverEnv(port, { civicDb: path.join(dir, 'civic.db'), lexicon, countdayDir }, process.env.E2E_BUILT === '1'));
    try {
      await provide({ url: server.url, countdayDir });
    } finally {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, { scope: 'worker', timeout: 180_000 }],
  baseURL: async ({ ownServer }, provide) => { await provide(ownServer.url); },
});
