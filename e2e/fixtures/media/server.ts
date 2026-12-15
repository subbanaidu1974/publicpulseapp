import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, type Instance } from '../../degraded-helpers';

/**
 * A private web server for the media specs: real routes, real database, the local-folder object store in a throwaway folder. The media service is
 * off on the shared server, and switches that change what every user sees (serving, the scan queue) must not leak to other specs, so each spec file
 * starts its own (as e2e/own-server.ts does for polls and videos). `extra` adds to or overrides the media switches below.
 */
export interface MediaServer extends Instance { dir: string }
export async function startMediaServer(extra: Record<string, string> = {}): Promise<MediaServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-e2e-media-'));
  const inst = await startServer(undefined, {
    CIVIC_DEMO_PERSONAS: '1', CIVIC_EXPOSE_DEV_MAIL: '1', CIVIC_OFFICER_APPLY_PER_IP_HOUR: '100000', CIVIC_DEMO_NEWS: '0', CIVIC_PREVIEW_SOURCES: '0',
    MEDIA_VIDEO_HOSTS: 'media.example.org', CIVIC_FEED_ALLOW_LOCAL: '1',
    MEDIA_UPLOADS_ENABLED: '1', MEDIA_STORE_DIR: path.join(dir, 'store'), MEDIA_DB: path.join(dir, 'content.db'),
    CIVIC_ISSUE_MEDIA_DIR: path.join(dir, 'issues'), ...extra,
  });
  return { ...inst, dir, stop: async () => { await inst.stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } };
}
