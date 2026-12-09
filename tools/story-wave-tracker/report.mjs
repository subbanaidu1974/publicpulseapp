// Agents record progress for the live story tracker: one event file per agent, so writers never collide.
// node tools/story-wave-tracker/report.mjs --dir <wave dir> --agent dev1 [--state working|waiting|done|failed]
//   [--story S-250 --status building|testing|done|partial|blocked] [--note "..."] [--worktree <path>]
/* global console, process */
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];

const { dir, agent, ...event } = args;
if (!dir || !agent || !/^[\w-]+$/.test(agent)) {
  console.error("usage: report.mjs --dir <wave dir> --agent <id> [--state s] [--story id --status s] [--note text] [--worktree path]");
  process.exit(1);
}
const events = join(resolve(dir), "events");
mkdirSync(events, { recursive: true });
appendFileSync(join(events, `${agent}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
console.log("recorded");
