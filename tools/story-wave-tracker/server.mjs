// Live tracker for one wave of stories and the agents working on them. Read-only, local only.
// node tools/story-wave-tracker/server.mjs <wave dir>   -> http://127.0.0.1:4610/
/* global console, process */
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] ?? ".wave");
const port = Number(process.env.PORT) || 4610;
const run = promisify(execFile);

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
};

function readEvents(agent) {
  try {
    return readFileSync(join(dir, "events", `${agent}.jsonl`), "utf8")
      .split("\n").filter(Boolean)
      .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  } catch { return []; }
}

// Evidence straight from git, independent of what an agent says about itself
async function gitFacts(worktree, base) {
  try {
    const git = async (...a) => (await run("git", ["-C", worktree, ...a], { timeout: 5000 })).stdout.trim();
    const [commits, dirty] = await Promise.all([git("rev-list", "--count", `${base}..HEAD`), git("status", "--porcelain")]);
    return { commits: Number(commits), uncommitted: dirty ? dirty.split("\n").length : 0 };
  } catch { return null; }
}

async function state() {
  const plan = readJson(join(dir, "plan.json"));
  let ids = (plan?.agents ?? []).map((a) => a.id);
  try { ids = [...new Set([...ids, ...readdirSync(join(dir, "events")).map((f) => f.replace(/\.jsonl$/, ""))])]; } catch { /* no events yet */ }

  const stories = new Map((plan?.stories ?? []).map((s) => [s.id, { ...s, status: s.owner ? "queued" : "no-code" }]));
  const agents = [];
  for (const id of ids) {
    const events = readEvents(id);
    let agentState = events.length ? "working" : "not started";
    let note = "", worktree = "";
    for (const e of events) {
      if (e.state) agentState = e.state;
      if (e.note) note = e.note;
      if (e.worktree) worktree = e.worktree;
      const story = e.story && stories.get(e.story);
      if (story) {
        if (e.status) story.status = e.status;
        if (e.note) story.note = e.note;
        story.at = e.at;
      }
    }
    const info = plan?.agents?.find((a) => a.id === id) ?? { id };
    agents.push({
      ...info, id, state: agentState, note,
      lastAt: events.at(-1)?.at ?? null,
      log: events.slice(-4).reverse(),
      git: worktree && plan?.base ? await gitFacts(worktree, plan.base) : null,
    });
  }
  return { now: new Date().toISOString(), planned: Boolean(plan), agents, stories: [...stories.values()] };
}

createServer(async (req, res) => {
  const send = (code, type, body) => {
    res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
    res.end(body);
  };
  if (req.method !== "GET") return send(405, "text/plain", "read only");
  if (req.url === "/api/state") return send(200, "application/json", JSON.stringify(await state()));
  if (req.url === "/") return send(200, "text/html", readFileSync(join(here, "index.html")));
  send(404, "text/plain", "not found");
}).listen(port, "127.0.0.1", () => console.log(`story wave tracker on http://127.0.0.1:${port}/ reading ${dir}`));
