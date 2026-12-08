import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrackerServer, deriveStatus, parseArgs } from "../../tools/deploy-tracker/server.mjs";

const task = (over: object = {}) => ({ id: "T1", title: "t", owner: "pipeline", status: "todo", link: { command: "deploy", stage: "smoke" }, ...over });
const plan = (...tasks: object[]) => ({ schema: 1, app: "demo", phases: [{ id: "P", title: "p", tasks }], flags: [] });
const run = (stageStatus: string, startedAt = "2026-01-01T00:00:00Z", command = "deploy", stage = "smoke") => ({
  command, startedAt, stages: [{ id: stage, status: stageStatus }],
});
const file = (...runs: object[]) => ({ schema: 1, app: "demo", runs });
const statusOf = (roadmap: object, runs: object) => (deriveStatus(roadmap, runs) as ReturnType<typeof plan>).phases[0].tasks.map((t: any) => t.status);

describe("deploy tracker: derived status", () => {
  it("maps the linked stage of a run", () => {
    for (const [stage, expected] of [["ok", "done"], ["warn", "done"], ["running", "doing"], ["failed", "blocked"]]) {
      expect(statusOf(plan(task()), { "demo.json": file(run(stage)) })).toEqual([expected]);
    }
  });
  it("takes the newest run whose stage ran, ignoring pending and skipped", () => {
    const runs = { "demo.json": file(run("skipped", "2026-01-04T00:00:00Z"), run("pending", "2026-01-03T00:00:00Z"), run("failed", "2026-01-02T00:00:00Z"), run("ok")) };
    expect(statusOf(plan(task()), runs)).toEqual(["blocked"]);
  });
  it("keeps the file value for owner tasks, unlinked tasks and other commands", () => {
    const tasks = [task({ owner: "owner" }), task({ link: undefined, status: "doing" }), task({ link: { command: "rollback", stage: "smoke" } })];
    expect(statusOf(plan(...tasks), { "demo.json": file(run("ok")) })).toEqual(["todo", "doing", "todo"]);
  });
  it("counts server runs but not another app's runs", () => {
    const server = task({ link: { command: "server-apply", stage: "server-setup" } });
    const runs = { "other.json": file(run("ok")), "_server.json": file(run("ok", undefined, "server-apply", "server-setup")) };
    expect(statusOf(plan(task(), server), runs)).toEqual(["todo", "done"]);
  });
  it("does not change its input and survives odd shapes", () => {
    const roadmap = plan(task());
    deriveStatus(roadmap, { "demo.json": file(run("ok")) });
    expect(roadmap.phases[0]).toMatchObject({ tasks: [{ status: "todo" }] });
    expect(() => deriveStatus({ phases: [null, { tasks: [null, task()] }] }, { "a.json": { runs: [null, {}] }, "b.json": null })).not.toThrow();
    expect(deriveStatus(null, {})).toBeNull();
  });
});

describe("deploy tracker: arguments", () => {
  it("defaults to this checkout and refuses unknown or unusable values", () => {
    const root = path.resolve(import.meta.dirname, "..", "..");
    expect(parseArgs([])).toEqual({ port: 4600, roadmap: path.join(root, "docs", "deploy-roadmap", "status.json"), statusDir: path.join(root, ".deploy", "status") });
    expect(parseArgs(["--port", "0", "--roadmap", "r.json", "--status-dir", "s"])).toEqual({ port: 0, roadmap: path.resolve("r.json"), statusDir: path.resolve("s") });
    for (const bad of [["--host", "0.0.0.0"], ["--port"], ["--port", "70000"], ["--roadmap", "--status-dir"]]) expect(() => parseArgs(bad)).toThrow();
  });
});

describe("deploy tracker: server", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deploy-tracker-"));
  const roadmap = path.join(dir, "status.json");
  const statusDir = path.join(dir, "status");
  let server: http.Server;
  let port = 0;

  const call = (url: string, { method = "GET", host = `127.0.0.1:${port}` } = {}) =>
    new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, path: url, method, headers: { host } }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ code: res.statusCode ?? 0, headers: res.headers, body }));
        })
        .on("error", reject)
        .end();
    });
  const api = async () => JSON.parse((await call("/api/status")).body);

  beforeAll(async () => {
    writeFileSync(roadmap, "﻿" + JSON.stringify(plan(task())));
    server = createTrackerServer({ roadmap, statusDir });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it("treats a missing status directory as no runs", async () => {
    const data = await api();
    expect(data).toMatchObject({ runs: {}, errors: [] });
    expect(data.roadmap.phases[0].tasks[0].status).toBe("todo");
    expect(Date.parse(data.generatedAt)).not.toBeNaN();
  });

  it("returns run files, derives status and reports bad files without quoting them", async () => {
    mkdirSync(statusDir);
    writeFileSync(path.join(statusDir, "demo.json"), JSON.stringify(file(run("ok"))));
    writeFileSync(path.join(statusDir, "broken.json"), "SECRET_VALUE{");
    writeFileSync(path.join(statusDir, "shape.json"), "[1]");
    writeFileSync(path.join(statusDir, "demo.json.123.tmp"), "{");
    mkdirSync(path.join(statusDir, "folder.json"));
    const data = await api();
    expect(Object.keys(data.runs)).toEqual(["demo.json"]);
    expect(data.roadmap.phases[0].tasks[0].status).toBe("done");
    expect(data.errors).toEqual(["broken.json: not valid JSON", "folder.json: not a file", 'shape.json: not a run file (no "runs" list)']);
    expect(JSON.stringify(data)).not.toContain("SECRET_VALUE");
  });

  it("stays up when the roadmap is bad or missing", async () => {
    writeFileSync(roadmap, "{");
    expect(await api()).toMatchObject({ roadmap: null, errors: expect.arrayContaining(["status.json: not valid JSON"]) });
    rmSync(roadmap);
    expect(await api()).toMatchObject({ roadmap: null, errors: expect.arrayContaining(["status.json: cannot be read (ENOENT)"]) });
  });

  it("serves a self-contained page that never builds HTML from data", async () => {
    const page = await call("/");
    expect(page.code).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(page.body).toBe(readFileSync(path.resolve(import.meta.dirname, "..", "..", "tools", "deploy-tracker", "index.html"), "utf8"));
    expect(page.body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|https?:\/\//);
  });

  it("allows GET and HEAD on two paths for local host names only", async () => {
    expect((await call("/api/status", { host: `localhost:${port}` })).code).toBe(200);
    const head = await call("/", { method: "HEAD" });
    expect([head.code, head.body]).toEqual([200, ""]);
    for (const url of ["/nope", "/index.html", "/server.mjs", "/api/status/", "/../package.json"]) expect((await call(url)).code).toBe(404);
    for (const host of ["evil.example", `127.0.0.1.evil.example:${port}`, `192.168.1.5:${port}`, `[::1]:${port}`]) expect((await call("/api/status", { host })).code).toBe(403);
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect((await call("/api/status", { method })).code).toBe(405);
  });
});
