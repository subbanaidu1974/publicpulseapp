import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STAGES, appSettings, ciResult, cleanDetail, commandRunner, createRecorder, expandHome, main, parseArgs, parseConf,
  serverSettings, sshArgs, verifyChecks,
} from "../../scripts/deploy.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const APP_CONF = [
  "# test app",
  "APP_NAME=people-pulse",
  "DOMAIN=teluguvoter.com",
  "WWW=1",
  "PORT=3200",
  "REPO_URL=https://github.com/example/repo.git",
  "BRANCH=main",
  "APP_DIR=/opt/apps/people-pulse",
  "COMPOSE_FILE=deploy/docker-compose.staging.yml",
  "ENV_FILE=/opt/apps/people-pulse/deploy/staging.env",
  "ENV_EXAMPLE=deploy/staging.env.example",
  "GEN_SECRETS=CIVIC_DEV_MASTER_KEY CIVIC_BACKUP_KEY",
  "HEALTH_PATH=/healthz",
  "BLOCK_PATHS=metrics",
  "SOURCE=upload",
  "BUILD=0",
  "IMAGE=people-pulse:staging",
  "SMOKE_ENV=NODE_ENV=staging APP_URL=https://teluguvoter.com",
  "SMOKE_PATHS=/healthz / /api/v1/degraded",
].join("\r\n");
const SERVER_CONF = "HOST=server.example\nSSH_USER=root\nSSH_PORT=22\nSSH_KEY=~/.ssh/test_key\n";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-deploy-test-"));
  roots.push(root);
  const vps = path.join(root, "deploy", "vps");
  fs.mkdirSync(path.join(vps, "apps"), { recursive: true });
  fs.writeFileSync(path.join(vps, "apps", "people-pulse.conf"), APP_CONF);
  fs.writeFileSync(path.join(vps, "server.conf"), SERVER_CONF);
  for (const f of ["vps-setup.sh", "app-deploy.sh", "ports.reserved"]) fs.writeFileSync(path.join(vps, f), "line one\r\nline two\r\n");
  return root;
}

type Call = { cmd: string; args: string[]; options: any };
type Reply = { status?: number; stdout?: string; stderr?: string };

/** A fake command runner. `answer` may override any call; the defaults make every stage succeed. */
function fakeRunner(answer: (c: Call) => Reply | undefined = () => undefined, transferCodes = { save: 0 as number | null, remote: 0 }) {
  const calls: Call[] = [];
  const transfers: { image: string; args: string[] }[] = [];
  return {
    calls,
    transfers,
    ssh: () => calls.filter((c) => c.cmd === "ssh").map((c) => c.args.at(-1) as string),
    async run(cmd: string, args: string[], options: any = {}) {
      const call = { cmd, args, options };
      calls.push(call);
      const own = answer(call);
      let stdout = "";
      const remote = args.at(-1) as string;
      if (cmd === "ssh" && remote.startsWith("printf %s ")) stdout = remote.slice("printf %s ".length);
      if (cmd === "ssh" && remote.endsWith(" release")) stdout = "CURRENT_IMAGE=people-pulse:aaa\nPREVIOUS_IMAGE=people-pulse:bbb\n";
      if (cmd === "git" && args.includes("rev-parse")) stdout = `${SHA}\n`;
      if (cmd === "git" && args.includes("status")) stdout = "";
      if (cmd === "git" && args.includes("archive")) fs.writeFileSync(args[args.indexOf("-o") + 1], "tar");
      if (cmd === "tar" && args[0] === "-xf") {
        fs.mkdirSync(path.join(options.cwd, "deploy"), { recursive: true });
        fs.writeFileSync(path.join(options.cwd, "deploy", "docker-compose.staging.yml"), "services:\r\n");
        fs.writeFileSync(path.join(options.cwd, "deploy", "staging.env.example"), "A=\r\n");
      }
      if (cmd === "tar" && args.includes("-cf")) fs.writeFileSync(path.join(options.cwd, args[args.indexOf("-cf") + 1]), "bundle");
      return { status: 0, stdout, stderr: "", ...own };
    },
    async transfer(image: string, args: string[]) {
      transfers.push({ image, args });
      return transferCodes;
    },
  };
}

const fakeFetch = (ci: object = { workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-01-01" }] }) =>
  async (url: string) => {
    if (url.startsWith("https://api.github.com/")) return { ok: true, status: 200, json: async () => ci };
    const u = new URL(url);
    const redirect = u.protocol === "http:" ? 301 : u.hostname.startsWith("www.") ? 308 : 0;
    const status = redirect || (u.pathname === "/metrics" ? 404 : 200);
    return { ok: status === 200, status, headers: { get: () => (redirect ? "https://teluguvoter.com/" : null) } };
  };

async function deploy(argv: string[], runner = fakeRunner(), extra: object = {}) {
  const root = (extra as { root?: string }).root ?? makeRoot();
  const output: string[] = [];
  const smoked: any[] = [];
  const code = await main(argv, {
    root,
    runner,
    fetch: fakeFetch(),
    smoke: async (image: string, options: object) => {
      smoked.push({ image, options });
      return 120;
    },
    log: (m: string) => output.push(m),
    error: (m: string) => output.push(m),
    ...extra,
  });
  const file = path.join(root, ".deploy", "status", argv[0].startsWith("server-") ? "_server.json" : "people-pulse.json");
  const status = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  return { code, root, status, run: status?.runs[0], output: output.join("\n"), smoked };
}

const stageStatus = (run: { stages: { id: string; status: string }[] }) => Object.fromEntries(run.stages.map((s) => [s.id, s.status]));

describe("deploy arguments", () => {
  it("reads a deploy command", () => {
    expect(parseArgs(["deploy", "--app", "people-pulse", "--ref", "origin/feature/x", "--dry-run"])).toMatchObject({
      command: "deploy", app: "people-pulse", ref: "origin/feature/x", dryRun: true,
    });
  });
  it("refuses wrong combinations and anything that is not plain text for a command line", () => {
    for (const argv of [
      [], ["nope"], ["constructor"], ["deploy"], ["server-check", "--app", "x"], ["verify", "--app", "x", "--dry-run"],
      ["rollback", "--app", "x", "--ref", "origin/main"], ["deploy", "--app", "x;rm"], ["deploy", "--app", "x", "--ref", "main"],
      ["deploy", "--app", "x", "--ref", "origin/a..b"], ["deploy", "--app", "x", "--host", "-oProxyCommand=sh"],
      ["deploy", "--app", "x", "--key", "-x"], ["deploy", "--app", "x", "--bogus"], ["deploy", "--app"],
    ]) expect(() => parseArgs(argv), argv.join(" ")).toThrow();
  });
  it("exits 2 on bad usage without running anything", async () => {
    const runner = fakeRunner();
    expect((await deploy(["deploy", "--app", "missing"], runner)).code).toBe(2);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("settings files", () => {
  it("keeps everything after the first = and drops CR and quotes", () => {
    expect(parseConf('# c\r\n\r\nSMOKE_ENV=A=1 B=x=y\r\nC="q"\r\n')).toEqual({ SMOKE_ENV: "A=1 B=x=y", C: "q" });
  });
  it("applies the defaults and strips the image tag", () => {
    const s = appSettings(APP_CONF, "people-pulse");
    expect(s).toMatchObject({ containerPort: "3000", smokeMemory: "384m", smokeMaxMb: 300, ciWorkflow: "ci.yml", imageRepo: "people-pulse", source: "upload" });
    expect(s.smokeEnv).toEqual([["NODE_ENV", "staging"], ["APP_URL", "https://teluguvoter.com"]]);
    expect(appSettings(APP_CONF.replace(/IMAGE=.*/, "IMAGE=host:5000/a/b:tag"), "people-pulse").imageRepo).toBe("host:5000/a/b");
    expect(appSettings(APP_CONF.replace(/SMOKE_PATHS=.*/, ""), "people-pulse").smokePaths).toEqual(["/healthz"]);
  });
  it("refuses unknown keys, a name that differs from the file and unsafe paths", () => {
    expect(() => appSettings(`${APP_CONF}\nWHAT=1`, "people-pulse")).toThrow(/unknown setting WHAT/);
    expect(() => appSettings(APP_CONF, "other")).toThrow(/APP_NAME/);
    expect(() => appSettings(APP_CONF.replace("/opt/apps/people-pulse\r", "/opt/$(id)\r"), "people-pulse")).toThrow(/APP_DIR/);
    expect(() => appSettings(APP_CONF.replace("deploy/staging.env.example", "../secret"), "people-pulse")).toThrow(/ENV_EXAMPLE/);
  });
  it("expands ~ in the key and lets --host and --key win", () => {
    expect(serverSettings(SERVER_CONF).key).toBe(path.join(os.homedir(), ".ssh/test_key"));
    expect(expandHome("/abs/key")).toBe("/abs/key");
    expect(serverSettings(SERVER_CONF, { host: "other.example", key: "k" })).toMatchObject({ host: "other.example", key: "k", port: "22" });
    expect(() => serverSettings("")).toThrow(/HOST and SSH_KEY/);
  });
});

describe("ssh and stages", () => {
  it("always uses the strict, key only options", () => {
    const args = sshArgs({ host: "h.example", user: "root", port: "22", key: "/k" }, "cmd");
    expect(args.join(" ")).toBe(
      "-o StrictHostKeyChecking=yes -o BatchMode=yes -o IdentitiesOnly=yes -o PreferredAuthentications=publickey "
      + "-o PasswordAuthentication=no -o ConnectTimeout=15 -o ServerAliveInterval=30 -i /k -p 22 root@h.example cmd",
    );
  });
  it("has the stage lists of the contract", () => {
    expect(STAGES.deploy).toEqual(["connect", "fetch", "ci", "build", "smoke", "transfer", "upload", "server-deploy", "verify"]);
    expect(STAGES.rollback).toEqual(["connect", "server-rollback", "verify"]);
    expect(STAGES.verify).toEqual(["verify"]);
    for (const c of ["server-check", "server-plan", "server-apply"] as const) expect(STAGES[c]).toEqual(["connect", "server-setup"]);
  });
});

describe("a run", () => {
  it("deploys through every stage and writes the status file", async () => {
    const runner = fakeRunner();
    const r = await deploy(["deploy", "--app", "people-pulse"], runner);
    expect(r.code, r.output).toBe(0);
    expect(r.status).toMatchObject({ schema: 1, app: "people-pulse" });
    expect(Object.keys(r.run).sort()).toEqual([
      "ci", "command", "dryRun", "finishedAt", "id", "image", "previousImage", "ref", "revision", "stages", "startedAt", "status", "toolsDirty", "toolsRevision",
    ]);
    expect(r.run.id).toMatch(/^\d{8}T\d{6}Z-deploy$/);
    expect(r.run).toMatchObject({
      status: "ok", dryRun: false, ref: "origin/main", revision: SHA, image: "people-pulse:0123456789ab",
      previousImage: "people-pulse:bbb", ci: "green", toolsRevision: SHA, toolsDirty: false,
    });
    expect(Object.values(stageStatus(r.run))).toEqual(Array(9).fill("ok"));
    for (const s of r.run.stages) expect(Object.keys(s).sort()).toEqual(["detail", "finishedAt", "id", "startedAt", "status"]);
    expect(runner.transfers[0].image).toBe("people-pulse:0123456789ab");
    expect(runner.transfers[0].args.at(-1)).toBe("gunzip | docker load");
    const remote = runner.ssh();
    expect(remote).toContain("docker version");
    expect(remote).toContain("docker image inspect people-pulse:0123456789ab >/dev/null");
    expect(remote).toContain('d=$(mktemp -d) && tar -xf - --no-same-owner -C "$d" && bash "$d/vps-setup.sh" install-tools; rc=$?; rm -rf "$d"; exit $rc');
    expect(remote).toContain("mkdir -p /opt/apps/people-pulse/releases/0123456789ab && tar -xf - --no-same-owner --no-same-permissions -C /opt/apps/people-pulse/releases/0123456789ab");
    expect(remote).toContain("bash /opt/vps/app-deploy.sh /opt/vps/apps/people-pulse.conf up --from /opt/apps/people-pulse/releases/0123456789ab --image people-pulse:0123456789ab");
    const build = runner.calls.find((c) => c.cmd === "docker")!.args;
    expect(build).toEqual(expect.arrayContaining(["--platform", "linux/amd64", "--provenance=false", `org.opencontainers.image.revision=${SHA}`]));
    expect(r.smoked[0].options).toMatchObject({ containerPort: "3000", secrets: ["CIVIC_DEV_MASTER_KEY", "CIVIC_BACKUP_KEY"], maxMb: 300 });
    // GNU tar reads "C:" as a remote host: tar only ever gets relative names
    for (const c of runner.calls.filter((x) => x.cmd === "tar")) expect(c.args.some((a) => /^[A-Za-z]:/.test(a))).toBe(false);
  });

  it("stops when the probe does not come back exactly", async () => {
    const runner = fakeRunner((c) => (c.cmd === "ssh" ? { stdout: `Welcome!\n${c.args.at(-1)}` } : undefined));
    const r = await deploy(["deploy", "--app", "people-pulse"], runner);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/forced command or session gate/);
    expect(runner.ssh()).toHaveLength(1);
    expect(stageStatus(r.run)).toMatchObject({ connect: "failed", fetch: "pending", verify: "pending" });
    expect(r.run.status).toBe("failed");
  });

  it("explains a host key error without touching known_hosts", async () => {
    const runner = fakeRunner((c) => (c.cmd === "ssh" ? { status: 255, stderr: "Host key verification failed." } : undefined));
    const r = await deploy(["server-check"], runner);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/IONOS console/);
    expect(r.output).toMatch(/never edits it/);
    expect(r.status.app).toBe("_server");
  });

  it("asks for server-apply when Docker is missing on the server", async () => {
    const runner = fakeRunner((c) => (c.args.at(-1) === "docker version" ? { status: 127 } : undefined));
    const r = await deploy(["rollback", "--app", "people-pulse"], runner);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/server-apply/);
  });

  it("never starts ssh in a dry run, even without server.conf", async () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, "deploy", "vps", "server.conf"));
    const runner = fakeRunner();
    const r = await deploy(["deploy", "--app", "people-pulse", "--dry-run"], runner, { root });
    expect(r.code, r.output).toBe(0);
    expect(runner.calls.some((c) => c.cmd === "ssh")).toBe(false);
    expect(runner.transfers).toHaveLength(0);
    expect(r.run.dryRun).toBe(true);
    expect(stageStatus(r.run)).toEqual({
      connect: "skipped", fetch: "ok", ci: "ok", build: "ok", smoke: "ok",
      transfer: "skipped", upload: "skipped", "server-deploy": "skipped", verify: "skipped",
    });
  });

  it("records a failed stage, keeps secrets out of it and stops there", async () => {
    const runner = fakeRunner();
    const r = await deploy(["deploy", "--app", "people-pulse"], runner, {
      smoke: async () => {
        throw new Error(`boom CIVIC_BACKUP_KEY=${"a".repeat(64)}\nsecond line`);
      },
    });
    expect(r.code).toBe(1);
    expect(stageStatus(r.run)).toMatchObject({ build: "ok", smoke: "failed", transfer: "pending", verify: "pending" });
    expect(r.run.stages.find((s: { id: string }) => s.id === "smoke").detail).toBe("boom CIVIC_BACKUP_KEY=***");
    expect(r.run.finishedAt).not.toBeNull();
    expect(runner.transfers).toHaveLength(0);
  });

  it("fails the transfer when either side fails", async () => {
    for (const codes of [{ save: 1 as number | null, remote: 0 }, { save: 0 as number | null, remote: 1 }, { save: null, remote: 255 }]) {
      const r = await deploy(["deploy", "--app", "people-pulse"], fakeRunner(undefined, codes));
      expect(stageStatus(r.run)).toMatchObject({ transfer: "failed", upload: "pending" });
    }
  });

  it("fails fetch when a release file is missing at that commit", async () => {
    const runner = fakeRunner((c) => (c.args.includes("cat-file") ? { status: 128 } : undefined));
    const r = await deploy(["deploy", "--app", "people-pulse", "--dry-run"], runner);
    expect(r.code).toBe(1);
    expect(stageStatus(r.run)).toMatchObject({ fetch: "failed", ci: "pending", transfer: "skipped" });
  });

  it("warns about CI without blocking", async () => {
    const r = await deploy(["deploy", "--app", "people-pulse", "--dry-run"], fakeRunner(), { fetch: fakeFetch({ workflow_runs: [] }) });
    expect(r.code).toBe(0);
    expect(r.run.ci).toBe("unknown");
    expect(stageStatus(r.run).ci).toBe("warn");
  });

  it("rolls back and records what runs now", async () => {
    const runner = fakeRunner();
    const r = await deploy(["rollback", "--app", "people-pulse"], runner);
    expect(r.code, r.output).toBe(0);
    expect(runner.ssh()).toContain("bash /opt/vps/app-deploy.sh /opt/vps/apps/people-pulse.conf rollback");
    expect(r.run).toMatchObject({ image: "people-pulse:aaa", previousImage: "people-pulse:bbb", ref: null });
  });

  it("verifies from this machine without ssh", async () => {
    const runner = fakeRunner();
    expect((await deploy(["verify", "--app", "people-pulse"], runner)).code).toBe(0);
    expect(runner.ssh()).toEqual([]);
    const broken = await deploy(["verify", "--app", "people-pulse"], fakeRunner(), {
      fetch: async () => ({ status: 200, headers: { get: () => null } }),
    });
    expect(broken.code).toBe(1);
    expect(verifyChecks(appSettings(APP_CONF, "people-pulse")).map((c) => `${c.status} ${c.url}`)).toEqual([
      "200 https://teluguvoter.com/healthz", "301 http://teluguvoter.com/", "308 https://www.teluguvoter.com/", "404 https://teluguvoter.com/metrics",
    ]);
  });
});

describe("tooling bundle", () => {
  it("is built by the system tar with LF line ends", async () => {
    let bundle: Buffer | undefined;
    const fake = fakeRunner();
    const runner = {
      ...fake,
      run: async (cmd: string, args: string[], options: any = {}) => {
        if (cmd === "tar") return commandRunner.run(cmd, args, options);
        if (options.input) bundle = options.input;
        return fake.run(cmd, args, options);
      },
    };
    const r = await deploy(["server-plan"], runner);
    expect(r.code, r.output).toBe(0);
    const text = bundle!.toString("latin1");
    for (const name of ["vps-setup.sh", "app-deploy.sh", "ports.reserved", "apps/people-pulse.conf"]) expect(text).toContain(name);
    expect(text).not.toContain("server.conf");
    expect(text).toContain("line one\nline two\n");
    expect(text).not.toContain("\r");
    expect(text.slice(257, 262)).toBe("ustar");
  });
});

describe("CI result and status file", () => {
  const run = (status: string, conclusion: string | null, created_at = "2026-01-01") => ({ status, conclusion, created_at });
  it("maps the newest workflow run", () => {
    expect(ciResult({ workflow_runs: [run("completed", "success")] })).toBe("green");
    expect(ciResult({ workflow_runs: [run("completed", "failure")] })).toBe("red");
    expect(ciResult({ workflow_runs: [run("in_progress", null)] })).toBe("pending");
    expect(ciResult({ workflow_runs: [run("completed", "skipped")] })).toBe("unknown");
    expect(ciResult({ workflow_runs: [] })).toBe("unknown");
    expect(ciResult({ message: "rate limited" })).toBe("unknown");
    expect(ciResult({ workflow_runs: [run("completed", "failure", "2026-01-01"), run("completed", "success", "2026-01-02")] })).toBe("green");
  });
  it("keeps one line of at most 300 characters", () => {
    expect(cleanDetail(`${"x".repeat(400)}\nmore`)).toHaveLength(300);
  });
  it("keeps the newest 20 runs, newest first", async () => {
    const file = path.join(makeRoot(), "status.json");
    for (let i = 0; i < 23; i++) await createRecorder({ file, app: "a", run: { id: String(i), stages: [] }, now: () => new Date() });
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.runs).toHaveLength(20);
    expect(saved.runs[0].id).toBe("22");
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
