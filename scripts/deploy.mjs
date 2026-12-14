// Local deploy pipeline for the apps on the shared VPS. Runs on the owner's machine; the server never builds.
// Design: docs/deploy-roadmap/CONTRACT.md.
//
//   npm run deploy -- server-check | server-plan | server-apply
//   npm run deploy -- deploy --app <name> [--ref origin/<branch>] [--dry-run]
//   npm run deploy -- rollback --app <name>
//   npm run deploy -- verify --app <name>
//   options for anything that connects: [--host h] [--key path] (defaults: deploy/vps/server.conf)
//
// App code (image, compose file, env example) comes from GitHub, never from this working folder. Server tooling
// (deploy/vps) comes from this checkout and is sent with LF line ends. Every run is recorded in .deploy/status/.
// SSH is key only with a known host key. This script never edits known_hosts and never works around a session gate.
// Exit 0 ok, 1 a stage failed, 2 bad usage or settings.
/* global console, process, fetch, AbortSignal, Buffer, setTimeout */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeTest, streamImage } from './release-image.mjs';

const SERVER_COMMANDS = { 'server-check': 'check', 'server-plan': 'plan', 'server-apply': 'apply' };

export const STAGES = {
  'server-check': ['connect', 'server-setup'],
  'server-plan': ['connect', 'server-setup'],
  'server-apply': ['connect', 'server-setup'],
  deploy: ['connect', 'fetch', 'ci', 'build', 'smoke', 'transfer', 'upload', 'server-deploy', 'verify'],
  rollback: ['connect', 'server-rollback', 'verify'],
  verify: ['verify'],
};
const DRY_RUN_STAGES = ['fetch', 'ci', 'build', 'smoke'];
const MAX_RUNS = 20;

// Everything that reaches a shell, ssh, git or docker command line is checked against these.
const SAFE = {
  app: /^[a-z][a-z0-9-]*$/,
  ref: /^origin\/(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  branch: /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  host: /^[A-Za-z0-9][A-Za-z0-9.-]*$/,
  user: /^[a-z_][a-z0-9_-]*$/,
  port: /^[0-9]{1,5}$/,
  domain: /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/,
  repoUrl: /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/,
  absDir: /^(?!.*\.\.)\/[A-Za-z0-9._/-]+$/,
  relFile: /^(?!.*\.\.)[A-Za-z0-9_.][A-Za-z0-9._/-]*$/,
  image: /^[a-z0-9][a-z0-9._/-]*(:[0-9]+\/[a-z0-9._/-]+)?(:[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/,
  urlPath: /^\/[A-Za-z0-9._/-]*$/,
  blockPaths: /^[A-Za-z0-9_/|.-]*$/,
  memory: /^[0-9]+[kmg]$/,
  number: /^[0-9]+$/,
  envName: /^[A-Za-z_][A-Za-z0-9_]*$/,
  workflow: /^[A-Za-z0-9_.-]+\.ya?ml$/,
};

export class UsageError extends Error {}

function check(name, value, pattern) {
  if (!pattern.test(value)) throw new UsageError(`unusable ${name}: ${JSON.stringify(value)}`);
  return value;
}
function checkKeyPath(value) {
  // passed to ssh as one argument (no shell); it must not look like an option or span lines
  if (!value || value.startsWith('-') || /[\x00-\x1f"]/.test(value)) throw new UsageError('unusable key path');
  return value;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(STAGES, command)) throw new UsageError(`command is one of: ${Object.keys(STAGES).join(', ')}`);
  const out = { command, app: null, ref: null, dryRun: false, host: null, key: null };
  const value = (flag) => {
    const v = rest.shift();
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  while (rest.length) {
    const a = rest.shift();
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--app') out.app = check('app name', value(a), SAFE.app);
    else if (a === '--ref') out.ref = check('ref (origin/<branch>)', value(a), SAFE.ref);
    else if (a === '--host') out.host = check('host', value(a), SAFE.host);
    else if (a === '--key') out.key = checkKeyPath(value(a));
    else throw new UsageError(`unknown argument ${a}`);
  }
  const server = Object.hasOwn(SERVER_COMMANDS, command);
  if (server && out.app) throw new UsageError(`${command} takes no --app`);
  if (!server && !out.app) throw new UsageError(`${command} needs --app <name>`);
  if (out.dryRun && command !== 'deploy') throw new UsageError('--dry-run is for deploy only');
  if (out.ref && command !== 'deploy') throw new UsageError('--ref is for deploy only');
  return out;
}

/** Plain KEY=value lines, split at the first "=" (values may contain "="), the same way app-deploy.sh reads them. */
export function parseConf(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    const key = eq < 0 ? line : line.slice(0, eq);
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new UsageError(`unreadable settings line: ${key.slice(0, 40)}`);
    out[key] = (eq < 0 ? '' : line.slice(eq + 1)).replace(/^"/, '').replace(/"$/, '');
  }
  return out;
}

const APP_KEYS = new Set(['APP_NAME', 'DOMAIN', 'WWW', 'PORT', 'REPO_URL', 'BRANCH', 'APP_DIR', 'COMPOSE_FILE', 'ENV_FILE', 'ENV_EXAMPLE',
  'GEN_SECRETS', 'HEALTH_PATH', 'BLOCK_PATHS', 'MAX_BODY', 'WEBROOT', 'MIN_FREE_MB', 'OTHER_SITES', 'BUILD', 'IMAGE',
  'DB_COMPOSE_FILE', 'SOURCE', 'CONTAINER_PORT', 'SMOKE_ENV', 'SMOKE_PATHS', 'SMOKE_MEMORY', 'SMOKE_MAX_MB', 'CI_WORKFLOW']);

const words = (s) => String(s ?? '').split(/\s+/).filter(Boolean);

export function appSettings(text, app) {
  const c = parseConf(text);
  for (const key of Object.keys(c)) if (!APP_KEYS.has(key)) throw new UsageError(`unknown setting ${key} in apps/${app}.conf`);
  const get = (key, fallback = '') => c[key] || fallback;
  const required = (key) => {
    if (!c[key]) throw new UsageError(`apps/${app}.conf: ${key} is required`);
    return c[key];
  };
  const healthPath = check('HEALTH_PATH', get('HEALTH_PATH', '/healthz'), SAFE.urlPath);
  const image = get('IMAGE') && check('IMAGE', get('IMAGE'), SAFE.image);
  const s = {
    appName: check('APP_NAME', required('APP_NAME'), SAFE.app),
    domain: check('DOMAIN', required('DOMAIN'), SAFE.domain),
    www: get('WWW', '1') === '1',
    repoUrl: check('REPO_URL', required('REPO_URL'), SAFE.repoUrl),
    branch: check('BRANCH', get('BRANCH', 'main'), SAFE.branch),
    appDir: check('APP_DIR', required('APP_DIR'), SAFE.absDir).replace(/\/+$/, ''),
    composeFile: check('COMPOSE_FILE', required('COMPOSE_FILE'), SAFE.relFile),
    envExample: get('ENV_EXAMPLE') && check('ENV_EXAMPLE', get('ENV_EXAMPLE'), SAFE.relFile),
    dbComposeFile: get('DB_COMPOSE_FILE') && check('DB_COMPOSE_FILE', get('DB_COMPOSE_FILE'), SAFE.relFile),
    source: get('SOURCE', 'git'),
    // the image repository is IMAGE without its tag (a registry port is not a tag)
    imageRepo: image.replace(/:[^:/]*$/, ''),
    healthPath,
    blockPaths: check('BLOCK_PATHS', get('BLOCK_PATHS'), SAFE.blockPaths).split('|').filter(Boolean),
    genSecrets: words(c.GEN_SECRETS).map((n) => check('GEN_SECRETS name', n, SAFE.envName)),
    containerPort: check('CONTAINER_PORT', get('CONTAINER_PORT', '3000'), SAFE.port),
    smokeEnv: words(c.SMOKE_ENV).map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 1) throw new UsageError('SMOKE_ENV is a space separated list of NAME=value');
      return [check('SMOKE_ENV name', pair.slice(0, eq), SAFE.envName), pair.slice(eq + 1)];
    }),
    smokePaths: (words(c.SMOKE_PATHS).length ? words(c.SMOKE_PATHS) : [healthPath]).map((p) => check('SMOKE_PATHS', p, SAFE.urlPath)),
    smokeMemory: check('SMOKE_MEMORY', get('SMOKE_MEMORY', '384m'), SAFE.memory),
    smokeMaxMb: Number(check('SMOKE_MAX_MB', get('SMOKE_MAX_MB', '300'), SAFE.number)),
    ciWorkflow: check('CI_WORKFLOW', get('CI_WORKFLOW', 'ci.yml'), SAFE.workflow),
  };
  if (s.appName !== app) throw new UsageError(`apps/${app}.conf: APP_NAME must be ${app} (the file name)`);
  if (!['git', 'upload'].includes(s.source)) throw new UsageError('SOURCE is git or upload');
  return s;
}

export function serverSettings(text, overrides = {}) {
  const c = parseConf(text);
  for (const key of Object.keys(c)) if (!['HOST', 'SSH_USER', 'SSH_PORT', 'SSH_KEY'].includes(key)) throw new UsageError(`unknown setting ${key} in server.conf`);
  const host = overrides.host || c.HOST;
  const key = overrides.key || c.SSH_KEY;
  if (!host || !key) throw new UsageError('HOST and SSH_KEY are needed (deploy/vps/server.conf, or --host and --key)');
  return {
    host: check('HOST', host, SAFE.host),
    user: check('SSH_USER', c.SSH_USER || 'root', SAFE.user),
    port: check('SSH_PORT', c.SSH_PORT || '22', SAFE.port),
    key: expandHome(checkKeyPath(key)),
  };
}

export function expandHome(file) {
  return file === '~' || /^~[/\\]/.test(file) ? path.join(os.homedir(), file.slice(1)) : file;
}

export function sshArgs(server, command) {
  return [
    '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no',
    '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30',
    '-i', server.key, '-p', server.port, `${server.user}@${server.host}`, command,
  ];
}

export const toolingCommand = (action) =>
  `d=$(mktemp -d) && tar -xf - --no-same-owner -C "$d" && bash "$d/vps-setup.sh" ${action}; rc=$?; rm -rf "$d"; exit $rc`;

/** GitHub "list workflow runs" answer to one word; the newest run for the commit decides. */
export function ciResult(body) {
  const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
  const newest = [...runs].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (!newest) return 'unknown';
  if (newest.status !== 'completed') return 'pending';
  if (newest.conclusion === 'success') return 'green';
  return ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(newest.conclusion) ? 'red' : 'unknown';
}

/** One line, at most 300 characters, no NAME=value pairs and nothing that looks like a key. */
export function cleanDetail(text) {
  const line = String(text ?? '').trim().split(/\r?\n/)[0] ?? '';
  return line
    .replace(/\b([A-Z][A-Z0-9_]{2,})=\S+/g, '$1=***')
    .replace(/\b[0-9a-fA-F]{48,}\b/g, '***')
    .slice(0, 300);
}

const stamp = (date) => date.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // Windows refuses the rename while a reader (the tracker) has the file open
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await sleep(50);
    }
  }
}

/** The status file of one app (or _server): newest run first, at most 20. */
export async function createRecorder({ file, app, run, now }) {
  let earlier = [];
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(old.runs)) earlier = old.runs;
  } catch {
    // no file yet, or unreadable: start a new history
  }
  const save = () => writeAtomic(file, `${JSON.stringify({ schema: 1, app, runs: [run, ...earlier].slice(0, MAX_RUNS) }, null, 2)}\n`);
  const stage = (id) => run.stages.find((s) => s.id === id);
  await save();
  return {
    run,
    async start(id) {
      Object.assign(stage(id), { status: 'running', startedAt: now().toISOString() });
      await save();
    },
    async end(id, status, detail) {
      Object.assign(stage(id), { status, finishedAt: now().toISOString(), detail: cleanDetail(detail) });
      await save();
    },
    async finish(status) {
      Object.assign(run, { status, finishedAt: now().toISOString() });
      await save();
    },
  };
}

/** Runs real programs without a shell. `stream` shows the output instead of capturing it. */
export const commandRunner = {
  run(cmd, args, { cwd, input, stream = false } = {}) {
    return new Promise((resolve) => {
      const out = stream ? 'inherit' : 'pipe';
      const child = spawn(cmd, args, {
        cwd,
        stdio: [input === undefined ? 'ignore' : 'pipe', out, out],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      const stdout = [];
      const stderr = [];
      child.stdout?.on('data', (d) => stdout.push(d));
      child.stderr?.on('data', (d) => stderr.push(d));
      child.on('error', (e) => resolve({ status: 127, stdout: '', stderr: `${cmd}: ${e.message}` }));
      child.on('close', (code) => resolve({ status: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
      if (input !== undefined) {
        child.stdin.on('error', () => {}); // the other side closed early; its exit code says why
        child.stdin.end(input);
      }
    });
  },
  transfer: (image, args) => streamImage(image, args),
};

async function must(ctx, cmd, args, options) {
  const r = await ctx.runner.run(cmd, args, options);
  if (r.status !== 0) {
    const tail = String(r.stderr ?? '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(`${cmd} ${args.find((a) => /^[a-z][a-z-]*$/.test(a)) ?? ''} failed (exit ${r.status})${tail ? `: ${tail}` : ''}`);
  }
  return r;
}

export function sshProblem(stderr, server) {
  const text = String(stderr ?? '');
  if (/host key verification failed|remote host identification has changed|no .* host key is known/i.test(text)) {
    return `The SSH host key of ${server.host} is unknown or has changed; nothing was sent.\n`
      + 'Verify it yourself: in the IONOS console run  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\n'
      + `and compare it with  ssh-keyscan -t ed25519 -p ${server.port} ${server.host} | ssh-keygen -lf -  run here.\n`
      + 'Only when both fingerprints match, update your known_hosts yourself. This script never edits it.';
  }
  if (/permission denied/i.test(text)) return `${server.user}@${server.host} refused the key. Check that its public key is authorized on the server.`;
  return null;
}

async function connect(ctx) {
  const token = `PPOK-${randomBytes(12).toString('hex')}`;
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, `printf %s ${token}`));
  const known = r.status === 0 ? null : sshProblem(r.stderr, ctx.server);
  if (known) throw new Error(known);
  if (r.status !== 0 || r.stdout !== token) {
    throw new Error(`The connection check failed (ssh exit ${r.status}): the server did not return exactly what was asked. `
      + `A forced command or session gate may be in the way; this pipeline does not work around it. ${String(r.stderr ?? '').trim().split('\n').slice(-2).join(' | ')}`);
  }
  if (ctx.opts.command === 'deploy' || ctx.opts.command === 'rollback') {
    const d = await ctx.runner.run('ssh', sshArgs(ctx.server, 'docker version'));
    if (d.status !== 0) throw new Error('Docker is not working on the server. Run first: npm run deploy -- server-apply');
  }
  return { detail: `${ctx.server.user}@${ctx.server.host} answers` };
}

const toLf = (file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));

async function withTempDir(work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-deploy-'));
  try {
    return await work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A ustar archive of `files` (paths relative to `dir`), as bytes. Only relative names reach tar: GNU tar reads "C:" as a host. */
async function tarFiles(ctx, temp, dir, files) {
  const name = 'bundle.tar';
  await must(ctx, 'tar', ['--format=ustar', '-cf', `../${name}`, ...files], { cwd: dir });
  return fs.readFileSync(path.join(temp, name));
}

/** The server tooling of this checkout, converted to LF. */
async function toolingTar(ctx) {
  const source = path.join(ctx.root, 'deploy', 'vps');
  const apps = fs.readdirSync(path.join(source, 'apps')).filter((f) => f.endsWith('.conf')).sort();
  const files = ['vps-setup.sh', 'app-deploy.sh', 'ports.reserved', ...apps.map((f) => `apps/${f}`)];
  return withTempDir(async (temp) => {
    const dir = path.join(temp, 'tools');
    fs.mkdirSync(path.join(dir, 'apps'), { recursive: true });
    for (const f of files) {
      if (!fs.existsSync(path.join(source, f))) throw new Error(`deploy/vps/${f} is missing in this checkout`);
      fs.copyFileSync(path.join(source, f), path.join(dir, f));
      toLf(path.join(dir, f));
    }
    return tarFiles(ctx, temp, dir, files);
  });
}

async function runTooling(ctx, action) {
  const input = await toolingTar(ctx);
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, toolingCommand(action)), { input, stream: true });
  if (r.status !== 0) throw new Error(`vps-setup.sh ${action} on the server ended with exit ${r.status} (see the output above)`);
}

const bareRepo = (ctx) => path.join(ctx.root, '.deploy', 'repos', `${ctx.opts.app}.git`);

async function fetchSource(ctx) {
  const { settings, run } = ctx;
  const repo = bareRepo(ctx);
  if (!fs.existsSync(path.join(repo, 'HEAD'))) {
    fs.mkdirSync(repo, { recursive: true });
    await must(ctx, 'git', ['init', '--bare', '--quiet', repo]);
    await must(ctx, 'git', ['-C', repo, 'remote', 'add', 'origin', settings.repoUrl]);
  } else {
    await must(ctx, 'git', ['-C', repo, 'remote', 'set-url', 'origin', settings.repoUrl]);
  }
  await must(ctx, 'git', ['-C', repo, 'fetch', '--quiet', '--prune', 'origin']);
  const sha = (await must(ctx, 'git', ['-C', repo, 'rev-parse', '--verify', `${run.ref}^{commit}`])).stdout.trim();
  check('commit id', sha, /^[0-9a-f]{40}$/);
  for (const file of [settings.composeFile, settings.envExample].filter(Boolean)) {
    const r = await ctx.runner.run('git', ['-C', repo, 'cat-file', '-e', `${sha}:${file}`]);
    if (r.status !== 0) throw new Error(`${file} does not exist in ${run.ref} (${sha.slice(0, 12)})`);
  }
  run.revision = sha;
  run.image = `${settings.imageRepo}:${sha.slice(0, 12)}`;
  return { detail: `${run.ref} is ${sha.slice(0, 12)}` };
}

async function checkCi(ctx) {
  const { settings, run } = ctx;
  const slug = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(\.git)?\/?$/.exec(settings.repoUrl)?.[1];
  let result = 'unknown';
  if (slug) {
    try {
      const res = await ctx.fetch(`https://api.github.com/repos/${slug}/actions/workflows/${settings.ciWorkflow}/runs?head_sha=${run.revision}`, {
        headers: { 'User-Agent': 'deploy-pipeline', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) result = ciResult(await res.json());
    } catch {
      // never blocks: stays unknown
    }
  }
  run.ci = result;
  return { status: result === 'green' ? 'ok' : 'warn', detail: `CI ${settings.ciWorkflow} is ${result}${result === 'green' ? '' : ' (not blocking)'}` };
}

async function build(ctx) {
  const { run } = ctx;
  const repo = bareRepo(ctx);
  return withTempDir(async (temp) => {
    const dir = path.join(temp, 'src');
    await ctx.runner.run('git', ['-C', repo, 'worktree', 'prune']);
    await must(ctx, 'git', ['-C', repo, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'worktree', 'add', '--detach', '--quiet', dir, run.revision]);
    try {
      await must(ctx, 'docker', ['build', '--platform', 'linux/amd64', '--provenance=false',
        '--label', `org.opencontainers.image.revision=${run.revision}`, '-t', run.image, dir], { stream: true });
    } finally {
      await ctx.runner.run('git', ['-C', repo, 'worktree', 'remove', '--force', dir]);
    }
    return { detail: `built ${run.image}` };
  });
}

async function smoke(ctx) {
  const s = ctx.settings;
  const mib = await ctx.smoke(ctx.run.image, {
    containerPort: s.containerPort,
    env: s.smokeEnv,
    secrets: s.genSecrets,
    healthPath: s.healthPath,
    paths: s.smokePaths,
    memory: s.smokeMemory,
    maxMb: s.smokeMaxMb,
  });
  return { detail: `healthy, ${s.smokePaths.length} path(s) answer 200, memory ${mib.toFixed(0)} MiB` };
}

async function transfer(ctx) {
  const { image } = ctx.run;
  const codes = await ctx.runner.transfer(image, sshArgs(ctx.server, 'gunzip | docker load'));
  // a killed "docker save" (null) means the ssh side stopped first
  if (codes.save !== 0 && codes.save !== null) throw new Error(`docker save failed (exit ${codes.save})`);
  if (codes.remote !== 0) throw new Error(`sending the image failed: ssh or docker load ended with exit ${codes.remote}`);
  if (codes.save !== 0) throw new Error('docker save was interrupted');
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, `docker image inspect ${image} >/dev/null`));
  if (r.status !== 0) throw new Error(`${image} is not on the server after the transfer`);
  return { detail: `${image} is on the server` };
}

const releaseDir = (ctx) => `${ctx.settings.appDir}/releases/${ctx.run.revision.slice(0, 12)}`;

async function upload(ctx) {
  const { settings, run } = ctx;
  await runTooling(ctx, 'install-tools');
  // app-deploy.sh upgrades the MySQL databases with the jobs of the release's own overlay, after a dump
  const database = settings.dbComposeFile ? [settings.dbComposeFile, path.posix.join(path.posix.dirname(settings.dbComposeFile), 'mysql/dump.sh')] : [];
  const files = [settings.composeFile, settings.envExample, ...database].filter(Boolean);
  const input = await withTempDir(async (temp) => {
    const dir = path.join(temp, 'release');
    fs.mkdirSync(dir);
    await must(ctx, 'git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-C', bareRepo(ctx), 'archive', '--format=tar',
      '-o', path.join(dir, 'source.tar'), run.revision, ...files]);
    await must(ctx, 'tar', ['-xf', 'source.tar'], { cwd: dir });
    for (const f of files) toLf(path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'REVISION'), `${run.revision}\n`);
    return tarFiles(ctx, temp, dir, [...files, 'REVISION']);
  });
  const target = releaseDir(ctx);
  // Windows tar marks files 666 and root would keep that: --no-same-permissions applies the server's umask instead
  await must(ctx, 'ssh', sshArgs(ctx.server, `mkdir -p ${target} && tar -xf - --no-same-owner --no-same-permissions -C ${target}`), { input });
  return { detail: `tooling installed, release files in ${target}` };
}

const appDeploy = (ctx, args) => `bash /opt/vps/app-deploy.sh /opt/vps/apps/${ctx.opts.app}.conf ${args}`;

/** `release` prints release.env (no secrets). Returns null when it cannot be read. */
async function readRelease(ctx) {
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, appDeploy(ctx, 'release')));
  if (r.status !== 0) return null;
  try {
    return parseConf(r.stdout);
  } catch {
    return null;
  }
}
const imageOrNull = (v) => (v && SAFE.image.test(v) ? v : null);

async function serverDeploy(ctx) {
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, appDeploy(ctx, `up --from ${releaseDir(ctx)} --image ${ctx.run.image}`)), { stream: true });
  if (r.status !== 0) throw new Error(`app-deploy.sh up ended with exit ${r.status} (see the output above)`);
  const release = await readRelease(ctx);
  if (!release) return { status: 'warn', detail: `${ctx.run.image} is up, but the release record could not be read` };
  ctx.run.previousImage = imageOrNull(release.PREVIOUS_IMAGE);
  return { detail: `${ctx.run.image} is up` };
}

async function serverRollback(ctx) {
  const r = await ctx.runner.run('ssh', sshArgs(ctx.server, appDeploy(ctx, 'rollback')), { stream: true });
  if (r.status !== 0) throw new Error(`app-deploy.sh rollback ended with exit ${r.status} (see the output above)`);
  const release = await readRelease(ctx);
  if (!release) return { status: 'warn', detail: 'rolled back, but the release record could not be read' };
  ctx.run.image = imageOrNull(release.CURRENT_IMAGE);
  ctx.run.previousImage = imageOrNull(release.PREVIOUS_IMAGE);
  ctx.run.revision = /^[0-9a-f]{12,40}$/.test(release.CURRENT_REVISION ?? '') ? release.CURRENT_REVISION : null;
  return { detail: `now running ${ctx.run.image ?? 'the previous release'}` };
}

/** The public checks, from this machine: certificate validated (Node's default), redirects not followed. */
export function verifyChecks({ domain, healthPath, www, blockPaths }) {
  return [
    { url: `https://${domain}${healthPath}`, status: 200 },
    { url: `http://${domain}/`, status: 301, location: `https://${domain}/` },
    ...(www ? [{ url: `https://www.${domain}/`, status: 308, location: `https://${domain}/` }] : []),
    ...blockPaths.map((p) => ({ url: `https://${domain}/${p.replace(/^\/+/, '')}`, status: 404 })),
  ];
}

async function verify(ctx) {
  const checks = verifyChecks(ctx.settings);
  const problems = [];
  for (const c of checks) {
    let got;
    try {
      const res = await ctx.fetch(c.url, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'deploy-pipeline' } });
      const location = res.headers.get('location');
      got = res.status !== c.status ? `answered ${res.status}, expected ${c.status}`
        : c.location && location !== c.location ? `redirects to ${location}, expected ${c.location}` : null;
    } catch (e) {
      got = `did not answer (${e.cause?.code ?? e.cause?.message ?? e.message})`;
    }
    ctx.log(`${got ? 'FAIL' : 'ok  '} ${c.url}${got ? ` ${got}` : ` ${c.status}`}`);
    if (got) problems.push(`${c.url} ${got}`);
  }
  if (problems.length) throw new Error(`${problems.length} of ${checks.length} checks failed: ${problems.join('; ')}`);
  const assets = await verifyAssets(ctx);
  return { detail: `${checks.length} public checks passed for ${ctx.settings.domain}${assets ? `, ${assets} page asset(s) downloaded in full` : ''}` };
}

/** A page can answer 200 while its scripts stall half-way, so download every script and stylesheet the home page names. */
async function verifyAssets(ctx) {
  const base = `https://${ctx.settings.domain}`;
  const read = async (url) => {
    const res = await ctx.fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'deploy-pipeline' } });
    if (res.status !== 200) throw new Error(`answered ${res.status}`);
    return typeof res.text === 'function' ? res.text() : '';
  };
  let url = `${base}/`;
  try {
    const names = [...new Set([...(await read(url)).matchAll(/(?:src|href)="(\/[^"/][^"]*\.(?:js|css))"/g)].map((m) => m[1]))];
    for (const name of names) {
      url = `${base}${name}`;
      await read(url);
      ctx.log(`ok   ${url} downloaded`);
    }
    return names.length;
  } catch (e) {
    throw new Error(`${url} could not be downloaded (${e.cause?.code ?? e.message})`);
  }
}

const RUN_STAGE = {
  connect,
  'server-setup': async (ctx) => {
    const action = SERVER_COMMANDS[ctx.opts.command];
    await runTooling(ctx, action);
    return { detail: `vps-setup.sh ${action} finished` };
  },
  fetch: fetchSource,
  ci: checkCi,
  build,
  smoke,
  transfer,
  upload,
  'server-deploy': serverDeploy,
  'server-rollback': serverRollback,
  verify,
};

function readSettingsFile(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`cannot read ${label}`);
  }
}

export async function main(argv, deps = {}) {
  const {
    root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    runner = commandRunner,
    fetch: fetchFn = fetch,
    smoke: smokeFn = smokeTest,
    now = () => new Date(),
    log = (m) => console.log(m),
    error = (m) => console.error(m),
  } = deps;
  const ctx = { root, runner, fetch: fetchFn, smoke: smokeFn, log };
  try {
    const opts = (ctx.opts = parseArgs(argv));
    const vps = path.join(root, 'deploy', 'vps');
    if (opts.app) {
      ctx.settings = appSettings(readSettingsFile(path.join(vps, 'apps', `${opts.app}.conf`), `deploy/vps/apps/${opts.app}.conf`), opts.app);
      if (opts.command !== 'verify' && ctx.settings.source !== 'upload') throw new UsageError(`${opts.command} needs SOURCE=upload in apps/${opts.app}.conf`);
      if (opts.command === 'deploy' && !ctx.settings.imageRepo) throw new UsageError(`deploy needs IMAGE in apps/${opts.app}.conf`);
    }
    if (opts.command !== 'verify' && !opts.dryRun) {
      const file = path.join(vps, 'server.conf');
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      ctx.server = serverSettings(text, opts);
    }
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    error(`${e.message}\nusage: npm run deploy -- <${Object.keys(STAGES).join('|')}> [--app <name>] [--ref origin/<branch>] [--dry-run] [--host h] [--key path]`);
    return 2;
  }

  const { opts } = ctx;
  const head = await runner.run('git', ['-C', root, 'rev-parse', 'HEAD']);
  const dirty = await runner.run('git', ['-C', root, 'status', '--porcelain']);
  const startedAt = now();
  const run = (ctx.run = {
    id: `${stamp(startedAt)}-${opts.command}`,
    command: opts.command,
    dryRun: opts.dryRun,
    ref: opts.command === 'deploy' ? (opts.ref ?? `origin/${ctx.settings.branch}`) : null,
    revision: null,
    image: null,
    previousImage: null,
    toolsRevision: head.status === 0 ? head.stdout.trim() : null,
    toolsDirty: dirty.status === 0 && dirty.stdout.trim() !== '',
    ci: null,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    status: 'running',
    stages: STAGES[opts.command].map((id) => ({
      id,
      status: opts.dryRun && !DRY_RUN_STAGES.includes(id) ? 'skipped' : 'pending',
      startedAt: null,
      finishedAt: null,
      detail: '',
    })),
  });
  const name = opts.app ?? '_server';
  const recorder = await createRecorder({ file: path.join(root, '.deploy', 'status', `${name}.json`), app: name, run, now });

  for (const stage of run.stages) {
    if (stage.status === 'skipped') continue;
    log(`\n== ${stage.id}`);
    await recorder.start(stage.id);
    try {
      const result = await RUN_STAGE[stage.id](ctx);
      await recorder.end(stage.id, result.status ?? 'ok', result.detail);
      log(`${result.status ?? 'ok'}: ${result.detail}`);
    } catch (e) {
      await recorder.end(stage.id, 'failed', e.message);
      await recorder.finish('failed');
      error(`\n${opts.command} stopped at "${stage.id}": ${e.message}`);
      return 1;
    }
  }
  await recorder.finish('ok');
  log(`\n${opts.command}${opts.dryRun ? ' (dry run: nothing was sent to the server)' : ''} finished`);
  return 0;
}

if (path.basename(process.argv[1] ?? '') === 'deploy.mjs') {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`\ndeploy stopped: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
