// Writes the record of a timed restore rehearsal (S-273, decision L17). Called by rehearse.sh pitr, and by tests/backend/restoreRecord.test.ts.
//   node drill-record.mjs <out folder> <lost seconds> <recovery seconds> <place: local-folder|minio> <ships every seconds> [rows per database]
// The record is headed SIMULATED, carries SIMULATED in its file name, measures against the proposed targets of D6 (lose at most 300 s, recover within
// 3600 s; proposed, not confirmed by the owner), and says what a rehearsal on this machine does not prove. Nothing here is a real drill.
import fs from "node:fs";
import path from "node:path";

export const TARGETS = { lostSeconds: 300, recoverySeconds: 3600 };

export function renderRecord({ lost, recovery, place, shipEvery, rows, at }) {
  const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of seconds`); return n; };
  lost = num(lost, "lost"); recovery = num(recovery, "recovery"); shipEvery = num(shipEvery, "shipEvery");
  if (!["local-folder", "minio"].includes(place)) throw new Error('place must be "local-folder" or "minio"');
  const yes = (ok) => (ok ? "met" : "NOT MET");
  const standIn = place === "minio"
    ? "The second place was a MinIO container on this same laptop. It proves the copy and fetch scripts work against an S3-compatible store. It is NOT a copy held off this server: losing this laptop loses it."
    : "The second place was a folder on this same laptop. It is NOT a copy held off this server.";
  return [
    "# SIMULATED timed restore rehearsal (local stand-in, not a drill from an off-server copy)",
    "",
    `- Made at: ${at}`,
    `- Second place used: ${place}`,
    `- Log shipping interval: ${shipEvery} s`,
    ...(rows ? [`- Rows added to each of the four databases before the loss: ${rows}`] : []),
    "",
    "## Result against the proposed targets (D6, not yet confirmed by the owner)",
    "",
    "| measure | target | measured | |",
    "| --- | ---: | ---: | --- |",
    `| changes lost (s) | ${TARGETS.lostSeconds} | ${lost} | ${yes(lost <= TARGETS.lostSeconds)} |`,
    `| loss to a user signed in (s) | ${TARGETS.recoverySeconds} | ${recovery} | ${yes(recovery <= TARGETS.recoverySeconds)} |`,
    "",
    "## What this does not prove",
    "",
    `- ${standIn}`,
    "- The time to notice the loss, to get a new host and to fetch from a real destination over a real link is not in these figures.",
    "- One run of the worst case of the timer (the server lost just before the next log run), one laptop, invented data.",
    "",
    "## Sign-off",
    "",
    "Data owner (name): ",
    "",
    "Signature: ",
    "",
    "Date: ",
    "",
  ].join("\n");
}

export const recordFileName = (at) => `RESTORE-REHEARSAL-SIMULATED-${at.replace(/[:.]/g, "-")}.md`;

if (process.argv[1] && path.basename(process.argv[1]) === "drill-record.mjs") {
  const [dir, lost, recovery, place, shipEvery, rows] = process.argv.slice(2);
  if (!dir || shipEvery === undefined) { console.error("usage: drill-record.mjs <out folder> <lost s> <recovery s> <local-folder|minio> <ship every s> [rows]"); process.exit(2); }
  const at = new Date().toISOString();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, recordFileName(at));
  fs.writeFileSync(file, renderRecord({ lost, recovery, place, shipEvery, rows, at }));
  console.log(file);
}
