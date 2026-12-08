// Local release pipeline: after a merge to main, take the code FROM GITHUB, build the image, check that the built
// image really runs, and publish it so the VPS can pull it. Runs on a developer machine with Docker; the small
// VPS never builds anything.
//
//   npm run release:image                       fetch origin/main, build, smoke test, push to the registry
//   npm run release:image -- --no-push          everything except publishing (a rehearsal)
//   npm run release:image -- --ref origin/some-branch
//   npm run release:image -- --transport ssh --ssh user@host [--ssh-key file]   copy over SSH instead of a registry
//
// What it does, each step stopping the run if it fails:
//   1 git fetch origin, then check out exactly origin/main (or --ref) in a throw-away worktree: your own working
//     folder, uncommitted edits and local branches are never part of the image
//   2 docker build for linux/amd64, tagged with the short commit and "staging"
//   3 smoke test: start the image with a 384 MB limit, wait for /healthz, load the home page and an API route,
//     and refuse to publish if memory goes over 300 MB
//   4 publish: docker push of both tags (registry), or docker save | ssh ... docker load
//   5 print the one command to run on the server
// It never reads or stores a password or token. Log in to the registry yourself, once: docker login ghcr.io
/* global console, process, fetch, AbortSignal, setTimeout */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createGzip } from 'node:zlib';

const DEFAULT_IMAGE = 'ghcr.io/subbanaidu1974/people-pulse';
const SAFE_IMAGE = /^[a-z0-9][a-z0-9._/:-]*$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_SSH = /^[A-Za-z_][A-Za-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/;

export function parseArgs(argv) {
  const out = { push: true, transport: 'registry', ref: 'origin/main', image: DEFAULT_IMAGE, ssh: '', sshKey: '' };
  const rest = [...argv];
  const value = (flag) => {
    const v = rest.shift();
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  while (rest.length) {
    const a = rest.shift();
    if (a === '--no-push') out.push = false;
    else if (a === '--ref') out.ref = value(a);
    else if (a === '--image') out.image = value(a);
    else if (a === '--transport') out.transport = value(a);
    else if (a === '--ssh') out.ssh = value(a);
    else if (a === '--ssh-key') out.sshKey = value(a);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!['registry', 'ssh'].includes(out.transport)) throw new Error('--transport is registry or ssh');
  if (!SAFE_IMAGE.test(out.image)) throw new Error(`unusable image name ${out.image}`);
  if (!SAFE_REF.test(out.ref)) throw new Error(`unusable ref ${out.ref}`);
  if (out.transport === 'ssh' && out.push && !SAFE_SSH.test(out.ssh)) throw new Error('--transport ssh needs --ssh user@host');
  return out;
}

const log = (m) => console.log(`\n== ${m}`);

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: options.quiet ? 'pipe' : 'inherit', ...options });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return r;
}
function must(cmd, args, options = {}) {
  const r = run(cmd, args, options);
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (exit ${r.status})${r.stderr ? `: ${String(r.stderr).trim().split('\n').slice(-3).join(' | ')}` : ''}`);
  return r;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return res.status;
  } catch {
    return 0;
  }
}

// What People Pulse needs to start; scripts/deploy.mjs passes each app's own values from its settings file.
const SMOKE_DEFAULTS = {
  containerPort: '3000',
  memory: '384m',
  maxMb: 300,
  healthPath: '/healthz',
  paths: ['/', '/api/v1/degraded'],
  env: [['NODE_ENV', 'staging'], ['PORT', '3000'], ['SERVE_BUILT', '1'], ['CIVIC_ALLOW_DEMO', '1'], ['TRUST_PROXY', '1'], ['APP_URL', 'https://teluguvoter.com']],
  secrets: ['CIVIC_DEV_MASTER_KEY', 'CIVIC_BACKUP_KEY'],
};

/** The `docker run` arguments of the smoke test. Each secret name gets a random throwaway value. */
export function smokeRunArgs(name, hostPort, image, options = {}) {
  const o = { ...SMOKE_DEFAULTS, ...options };
  const env = [...o.env, ...o.secrets.map((n) => [n, randomBytes(32).toString('hex')])];
  return ['run', '-d', '--name', name, '-m', o.memory, '-p', `127.0.0.1:${hostPort}:${o.containerPort}`,
    ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]), image];
}

/** The smoke test: the built image must start, answer, and stay small. Returns the memory in MiB. */
export async function smokeTest(image, options = {}) {
  const o = { ...SMOKE_DEFAULTS, ...options };
  const name = `pp-release-smoke-${process.pid}`;
  const port = await freePort();
  try {
    must('docker', smokeRunArgs(name, port, image, o), { quiet: true });
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) {
      healthy = (await get(`http://127.0.0.1:${port}${o.healthPath}`)) === 200;
      if (!healthy) await sleep(2000);
    }
    if (!healthy) {
      const logs = run('docker', ['logs', '--tail', '15', name], { quiet: true });
      throw new Error(`the image did not become healthy in 80 seconds:\n${logs.stdout}${logs.stderr}`);
    }
    for (const p of o.paths) {
      const status = await get(`http://127.0.0.1:${port}${p}`);
      if (status !== 200) throw new Error(`GET ${p} answered ${status}, expected 200`);
    }
    const burst = o.paths.includes('/') ? '/' : o.healthPath;
    for (let i = 0; i < 40; i++) await get(`http://127.0.0.1:${port}${burst}`);
    const stats = must('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', name], { quiet: true }).stdout.trim();
    const mib = Number.parseFloat(stats.split('/')[0]) * (/GiB/.test(stats.split('/')[0]) ? 1024 : 1);
    if (!(mib < o.maxMb)) throw new Error(`memory after a burst of requests is ${stats}, over the ${o.maxMb} MiB limit`);
    return mib;
  } finally {
    run('docker', ['rm', '-f', name], { quiet: true });
  }
}

function pushRegistry(tags) {
  for (const t of tags) {
    const r = run('docker', ['push', t], { quiet: true });
    if (r.status !== 0) {
      const text = `${r.stdout}${r.stderr}`;
      if (/error from registry: denied|permission_denied|requested access to the resource is denied/i.test(text)) {
        throw new Error(`the registry knows you but refuses the write. Usual causes: the token is a fine-grained one (the container registry needs a CLASSIC token with write:packages), or the logged-in GitHub user is not allowed to write to the owner in the image name (${t.split('/').slice(0, 2).join('/')}). Log in as that owner, or pass --image ghcr.io/<your-login>/people-pulse.`);
      }
      if (/unauthorized|authentication required|no basic auth/i.test(text)) {
        throw new Error(`the registry refused the push. Log in yourself, once, then run this again:\n  docker login ghcr.io -u <your GitHub user>\nUse a personal access token with the write:packages permission as the password. This script never sees it.`);
      }
      throw new Error(`docker push ${t} failed: ${text.trim().split('\n').slice(-3).join(' | ')}`);
    }
    console.log(`pushed ${t}`);
  }
}

/** `docker save | gzip | ssh <sshArgs>`. Resolves with both exit codes; "save" is null when it had to be stopped. */
export function streamImage(image, sshArgs, spawnFn = spawn) {
  return new Promise((resolve, reject) => {
    const save = spawnFn('docker', ['save', image], { stdio: ['ignore', 'pipe', 'inherit'] });
    const remote = spawnFn('ssh', sshArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
    const codes = {};
    const done = () => {
      if ('save' in codes && 'remote' in codes) resolve(codes);
    };
    // gzip in Node, so it works the same on every machine
    save.stdout.pipe(createGzip()).pipe(remote.stdin);
    remote.stdin.on('error', () => {}); // ssh went away: its exit code says why
    save.on('close', (code) => {
      codes.save = code;
      done();
    });
    remote.on('close', (code) => {
      codes.remote = code;
      if (code !== 0 && !('save' in codes)) save.kill(); // nobody is reading any more
      done();
    });
    save.on('error', reject);
    remote.on('error', reject);
  });
}

async function pushSsh(image, { ssh, sshKey }) {
  const sshArgs = ['-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', ...(sshKey ? ['-i', sshKey, '-o', 'IdentitiesOnly=yes'] : []), ssh, 'gunzip | docker load'];
  const codes = await streamImage(image, sshArgs);
  if (codes.save !== 0 && codes.save !== null) throw new Error(`docker save exited ${codes.save}`);
  if (codes.remote !== 0) throw new Error(`ssh exited ${codes.remote}. A server that gates SSH sessions will refuse this: use --transport registry`);
}

export async function main(argv) {
  const opts = parseArgs(argv);
  const top = must('git', ['rev-parse', '--show-toplevel'], { quiet: true }).stdout.trim();
  log('1 fetch from GitHub and check out a clean copy');
  must('git', ['-C', top, 'fetch', '--quiet', 'origin']);
  const sha = must('git', ['-C', top, 'rev-parse', opts.ref], { quiet: true }).stdout.trim();
  const short = sha.slice(0, 9);
  const dir = path.join(os.tmpdir(), `pp-release-${short}-${process.pid}`);
  must('git', ['-C', top, 'worktree', 'add', '--detach', '--quiet', dir, sha]);
  console.log(`${opts.ref} is ${short}; building from ${dir}`);
  const tags = [`${opts.image}:${short}`, `${opts.image}:staging`];
  try {
    log('2 build (linux/amd64)');
    must('docker', ['build', '--platform', 'linux/amd64', '--label', `org.opencontainers.image.revision=${sha}`, ...tags.flatMap((t) => ['-t', t]), dir]);
    log('3 smoke test the built image');
    const mib = await smokeTest(tags[0]);
    console.log(`healthy, home page and API answer, memory ${mib.toFixed(0)} MiB`);
    if (!opts.push) {
      log('4 not publishing (--no-push)');
      console.log(`built ${tags.join(' and ')} locally`);
      return;
    }
    log(`4 publish (${opts.transport})`);
    if (opts.transport === 'registry') pushRegistry(tags);
    else await pushSsh(tags[1], opts);
    log('5 on the server');
    console.log(`Published ${tags[1]}. To put a release on the server use the deploy pipeline:\n  npm run deploy -- deploy --app people-pulse`);
  } finally {
    run('git', ['-C', top, 'worktree', 'remove', '--force', dir], { quiet: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (path.basename(process.argv[1] ?? '') === 'release-image.mjs') {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`\nrelease stopped: ${e.message}`);
    process.exit(1);
  });
}
