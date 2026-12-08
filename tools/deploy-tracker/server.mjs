#!/usr/bin/env node
// Read-only local page for the deployment roadmap and the pipeline's run files.
// Contract: docs/deploy-roadmap/CONTRACT.md, sections 7 and 8. Node built-ins only.
//
//   node tools/deploy-tracker/server.mjs [--port 4600] [--roadmap <file>] [--status-dir <dir>]
//
// The defaults belong to the checkout that holds this script. Relative arguments are
// resolved from the current directory.
/* global Buffer, console, process */
import http from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PAGE = path.join(HERE, 'index.html');
const HOST = '127.0.0.1';
// Any other Host name is refused, so a web page cannot read the data through DNS rebinding.
const ALLOWED_HOST = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const SERVER_RUNS = '_server.json';
const FROM_STAGE = { ok: 'done', warn: 'done', running: 'doing', failed: 'blocked' };
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

/**
 * Returns a copy of the roadmap in which linked tasks take their status from the runs.
 * Only the runs of the roadmap's own app and the server runs count, so deploying
 * another app does not tick off this app's tasks.
 */
export function deriveStatus(roadmap, runsByFile) {
  if (!isObject(roadmap) || !Array.isArray(roadmap.phases)) return roadmap;
  const own = typeof roadmap.app === 'string' ? `${roadmap.app}.json` : null;
  const runs = Object.entries(runsByFile ?? {})
    .filter(([name]) => own === null || name === own || name === SERVER_RUNS)
    .flatMap(([, file]) => list(file?.runs))
    .filter(isObject)
    .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));

  const derive = (task) => {
    if (!isObject(task) || !isObject(task.link) || task.owner === 'owner') return task;
    for (const run of runs) {
      if (run.command !== task.link.command) continue;
      const stage = list(run.stages).find((s) => s?.id === task.link.stage);
      if (!stage || stage.status === 'pending' || stage.status === 'skipped') continue;
      return Object.hasOwn(FROM_STAGE, stage.status) ? { ...task, status: FROM_STAGE[stage.status] } : task;
    }
    return task;
  };

  return {
    ...roadmap,
    phases: roadmap.phases.map((phase) =>
      isObject(phase) ? { ...phase, tasks: list(phase.tasks).map(derive) } : phase,
    ),
  };
}

// Error texts name the file only: a parser message would quote its content.
async function readJson(file, label, errors) {
  let text;
  try {
    const info = await stat(file);
    if (!info.isFile()) {
      errors.push(`${label}: not a file`);
      return null;
    }
    if (info.size > MAX_BYTES) {
      errors.push(`${label}: larger than ${MAX_BYTES} bytes`);
      return null;
    }
    text = await readFile(file, 'utf8');
  } catch (e) {
    errors.push(`${label}: cannot be read (${e.code ?? 'error'})`);
    return null;
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    errors.push(`${label}: not valid JSON`);
    return null;
  }
}

async function collectStatus({ roadmap, statusDir }) {
  const errors = [];
  let plan = await readJson(roadmap, path.basename(roadmap), errors);
  if (plan !== null && !(isObject(plan) && Array.isArray(plan.phases))) {
    errors.push(`${path.basename(roadmap)}: not a roadmap (no "phases" list)`);
    plan = null;
  }

  let names = [];
  try {
    names = (await readdir(statusDir)).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
  } catch (e) {
    // No directory yet means no run yet.
    if (e.code !== 'ENOENT') errors.push(`status directory: cannot be read (${e.code ?? 'error'})`);
  }

  const entries = [];
  for (const name of names) {
    const data = await readJson(path.join(statusDir, name), name, errors);
    if (data === null) continue;
    if (isObject(data) && Array.isArray(data.runs)) entries.push([name, data]);
    else errors.push(`${name}: not a run file (no "runs" list)`);
  }
  const runs = Object.fromEntries(entries);

  return { generatedAt: new Date().toISOString(), roadmap: deriveStatus(plan, runs), runs, errors };
}

/** Returns an unstarted server. The caller chooses the port and must listen on 127.0.0.1. */
export function createTrackerServer({ roadmap, statusDir }) {
  return http.createServer(async (req, res) => {
    const send = (code, type, body, extra) => {
      res.writeHead(code, {
        ...HEADERS,
        'Content-Type': `${type}; charset=utf-8`,
        'Content-Length': Buffer.byteLength(body),
        ...extra,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    try {
      if (!ALLOWED_HOST.test(req.headers.host ?? '')) return send(403, 'text/plain', 'Forbidden host\n');
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, 'text/plain', 'Method not allowed\n', { Allow: 'GET, HEAD' });
      }
      const url = (req.url ?? '').split('?')[0];
      if (url === '/') return send(200, 'text/html', await readFile(PAGE, 'utf8'));
      if (url === '/api/status') {
        return send(200, 'application/json', JSON.stringify(await collectStatus({ roadmap, statusDir })));
      }
      return send(404, 'text/plain', 'Not found\n');
    } catch (e) {
      console.error(`deploy-tracker: ${e.message}`);
      if (!res.headersSent) send(500, 'text/plain', 'Internal error\n');
      else res.end();
    }
  });
}

export function parseArgs(argv) {
  const opts = {
    port: 4600,
    roadmap: path.join(ROOT, 'docs', 'deploy-roadmap', 'status.json'),
    statusDir: path.join(ROOT, '.deploy', 'status'),
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!['--port', '--roadmap', '--status-dir'].includes(flag)) throw new Error(`unknown argument: ${flag}`);
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    if (flag === '--port') {
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new Error(`unusable port: ${value}`);
      opts.port = Number(value);
    } else if (flag === '--roadmap') opts.roadmap = path.resolve(value);
    else opts.statusDir = path.resolve(value);
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`deploy-tracker: ${e.message}`);
    console.error('usage: server.mjs [--port 4600] [--roadmap <file>] [--status-dir <dir>]');
    process.exitCode = 2;
    return;
  }
  const server = createTrackerServer(opts);
  server.on('error', (e) => {
    console.error(`deploy-tracker: ${e.message}`);
    process.exitCode = 1;
  });
  server.listen(opts.port, HOST, () => {
    console.log(`Deploy tracker: http://${HOST}:${server.address().port}/`);
    console.log(`  roadmap:    ${opts.roadmap}`);
    console.log(`  status dir: ${opts.statusDir}`);
  });
}

const invoked = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (invoked()) main(process.argv.slice(2));
