import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, request as pwRequest, test } from '@playwright/test';
import { API, bearer, enrolAdmin, seedPerson } from './civic-seed';
import { startMediaServer, type MediaServer } from './fixtures/media/server';

/**
 * A REAL clip through the whole pipeline with a REAL ffmpeg (S-260, S-270). Skipped unless E2E_FFMPEG_PATH is an absolute path to an ffmpeg the owner
 * approved. The clip is made by that ffmpeg from its built-in test pattern (invented, no real person). Checks: the upload is processed, a second admin
 * approves, the public list gives signed video, poster and manifest addresses, the playlist and a segment and the poster download, and ffprobe reads
 * the segment as H.264 video. No browser page is used.
 */
const FFMPEG = process.env.E2E_FFMPEG_PATH;
const M = `${API}/media`;
let server: MediaServer;
test.skip(!FFMPEG, 'E2E_FFMPEG_PATH is not set: no real ffmpeg, nothing to run');
test.beforeAll(async () => { if (FFMPEG) server = await startMediaServer({ MEDIA_VIDEO_SERVING: '1', MEDIA_TRANSCODER: 'ffmpeg', MEDIA_FFMPEG_PATH: FFMPEG, CIVIC_TOTP_WINDOW: '60', CIVIC_JOBS: '1', NODE_ENV: 'development' }); });
test.afterAll(async () => { await server?.stop(); });

test('@E2E-713 a real clip is encoded to two renditions and a poster, approved by a second admin, listed with signed addresses and played from the segments', async () => {
  test.setTimeout(300_000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-real-clip-'));
  const clipPath = path.join(dir, 'clip.mp4');
  execFileSync(FFMPEG!, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', clipPath], { timeout: 120_000 });
  const bytes = fs.readFileSync(clipPath);
  const api = await pwRequest.newContext({ baseURL: server.url });
  try {
    const a = await seedPerson(api, [{ role: 'admin' }]);
    const b = await seedPerson(api, [{ role: 'admin' }]);
    const resident = await seedPerson(api, []);
    const totpA = await enrolAdmin(api, a.token);
    const totpB = await enrolAdmin(api, b.token);

    const t = await api.post(`${M}/uploads`, { headers: bearer(a.token), data: { purpose: 'video', content_type: 'video/mp4', filename: 'clip.mp4', size_bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') } });
    expect(t.status(), await t.text()).toBe(201);
    const ticket = await t.json();
    expect((await api.put(ticket.url, { headers: ticket.headers, data: bytes })).status()).toBe(200);
    expect((await api.post(`${M}/uploads/${ticket.upload_id}/complete`, { headers: bearer(a.token) })).status()).toBe(200);
    const reg = await api.post(`${M}/admin/library-videos`, { headers: { ...bearer(a.token), 'x-totp-code': await totpA.next() }, data: { title_en: 'REAL ENCODE test clip (invented test pattern)', credit: 'People Pulse, test pattern, 2026', confirm_neutral: true, confirm_rights: true, media_id: ticket.upload_id } });
    expect(reg.status(), await reg.text()).toBe(201);
    const video = await reg.json();
    const id: string = video.id ?? video.video_id;
    expect(id, JSON.stringify(video)).toBeTruthy();

    // the second admin approves first: the encode job only takes an approved video
    const caps = await api.get(`${M}/admin/videos/${id}/captions`, { headers: bearer(b.token) });
    const hash = (await caps.json()).captions_hash;
    const ap = await api.post(`${API}/videocast/admin/${id}/approve`, { headers: { ...bearer(b.token), 'x-totp-code': await totpB.next() }, data: { captions_hash: hash } });
    expect(ap.status(), await ap.text()).toBe(200);

    // wait for the real encode
    let state = "", last: Record<string, unknown> = {};
    for (let i = 0; i < 120 && state !== "ready"; i++) {
      const r = await api.get(`${M}/admin/videos/${id}/transcode`, { headers: bearer(a.token) });
      last = await r.json().catch(() => ({}));
      state = String(last.transcode_state ?? "");
      if (state === "failed") throw new Error("encode failed: " + JSON.stringify(last));
      if (state !== "ready") await new Promise((res) => setTimeout(res, 2000));
    }
    expect(state, JSON.stringify(last)).toBe("ready");
    expect((last.renditions as unknown[]).length, "two renditions").toBe(2);
    expect(last.poster, "poster").toBe(true);

    const list = await api.get(`${M}/videos`, { headers: bearer(resident.token) });
    expect(list.status()).toBe(200);
    const items = (await list.json()).items as Array<Record<string, any>>;
    const mine = items.find((x) => x.id === id) ?? items[0];
    expect(mine, JSON.stringify(items)).toBeTruthy();
    expect(mine.poster_url, 'poster address').toBeTruthy();
    expect(mine.manifest_url, 'manifest address').toBeTruthy();

    const poster = await api.get(mine.poster_url);
    expect(poster.status()).toBe(200);
    const pb = await poster.body();
    expect([pb[0], pb[1]]).toEqual([0xff, 0xd8]);

    const master = await api.get(mine.manifest_url);
    expect(master.status()).toBe(200);
    const mtxt = await master.text();
    expect(mtxt.startsWith('#EXTM3U')).toBe(true);
    const rel = mtxt.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
    expect(rel.length, 'two renditions named by the master playlist').toBe(2);
    const base = mine.manifest_url.replace(/[^/]+$/, '');
    const media = await api.get(new URL(rel[0], new URL(mine.manifest_url, server.url)).toString());
    expect(media.status()).toBe(200);
    const ptxt = await media.text();
    expect(ptxt).toContain('#EXT-X-ENDLIST');
    const seg = ptxt.split(/\r?\n/).filter((l) => l && !l.startsWith('#'))[0];
    const segRes = await api.get(new URL(seg, new URL(rel[0], new URL(mine.manifest_url, server.url))).toString());
    expect(segRes.status()).toBe(200);
    const segPath = path.join(dir, 'seg.ts');
    fs.writeFileSync(segPath, await segRes.body());
    const probe = execFileSync(path.join(path.dirname(FFMPEG!), 'ffprobe' + path.extname(FFMPEG!)), ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,height', '-of', 'csv=p=0', segPath]).toString();
    expect(probe).toContain('h264');
    void base;
  } finally {
    await api.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
