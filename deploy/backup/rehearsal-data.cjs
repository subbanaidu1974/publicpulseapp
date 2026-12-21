// SYNTHETIC rows and files for backup/rebuild-rehearsal.sh (S-273), run with `node -` inside the throw-away app container.
//   node - seed          a person, an issue photo row, a submitted photo and a consultation recording, each with its file; and three small
//                        files in the media content store (MEDIA_STORE_DIR, under private/ and public/, which media-backup.cjs copies)
//   node - fingerprint   one line per row and file, to compare the old machine with the rebuilt one
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const base = "/var/lib/pulse";
const db = (store) => new DatabaseSync(`${base}/civic.${store}.db`);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = {
  "civic-media": [`${base}/media`, "synthetic-issue-photo.jpg"],
  "consultation-audio": [`${base}/media/consultation-audio`, "synthetic/clause-1.mp3"],
  "photo-submissions": [`${base}/photo-submissions`, "synthetic-submitted.png"],
};
const storeDir = process.env.MEDIA_STORE_DIR || `${base}/media-store`;
const storeFiles = ["private/synthetic/object-1.bin", "private/synthetic/object-2.bin", "public/synthetic/object-3.bin"];
const at = (root) => path.join(...files[root]);
// fills every NOT NULL column that is not given with a neutral value, so the rows stay valid as columns are added
function insert(store, table, values) {
  const d = db(store);
  d.exec("PRAGMA foreign_keys=OFF");
  const row = { ...values };
  for (const c of d.prepare(`PRAGMA table_info(${table})`).all()) {
    if (!(c.name in row) && c.notnull && c.dflt_value === null) row[c.name] = /INT/i.test(c.type) ? 1 : "synthetic";
  }
  const names = Object.keys(row);
  d.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((n) => row[n]));
  d.close();
}
if (process.argv[2] === "seed") {
  for (const root of Object.keys(files)) {
    fs.mkdirSync(path.dirname(at(root)), { recursive: true });
    fs.writeFileSync(at(root), Buffer.concat([Buffer.from("SYNTHETIC " + root + "\n"), crypto.randomBytes(4096)]));
  }
  for (const k of storeFiles) {
    fs.mkdirSync(path.dirname(path.join(storeDir, k)), { recursive: true });
    fs.writeFileSync(path.join(storeDir, k), Buffer.concat([Buffer.from("SYNTHETIC " + k + "\n"), crypto.randomBytes(2048)]));
  }
  const of = (root) => ({ bytes: fs.statSync(at(root)).size, sha256: sha(fs.readFileSync(at(root))) });
  const later = "2099-01-01T00:00:00.000Z", now = new Date().toISOString();
  insert("identity", "persons", { id: "synthetic-person", created_at: now, eligible_from: now });
  insert("issues", "issue_media", { id: "a".repeat(32), owner_id: "synthetic", kind: "photo", mime: "image/jpeg", bytes: of("civic-media").bytes, file: files["civic-media"][1], issue_id: "synthetic-issue", created_at: now, retain_until: later });
  insert("identity", "photo_submissions", { id: "synthetic-photo", created_at: now, file: files["photo-submissions"][1], mime: "image/png", status: "pending", ...of("photo-submissions") });
  insert("survey", "consultation_audio_files", { id: "synthetic-audio", consultation_id: "synthetic", file_id: "synthetic", path: files["consultation-audio"][1], uploaded_at: now, ...of("consultation-audio") });
  console.log("seeded SYNTHETIC rows and files");
} else {
  for (const [store, table] of [["identity", "persons"], ["issues", "issue_media"], ["identity", "photo_submissions"], ["survey", "consultation_audio_files"]]) {
    const d = db(store);
    console.log(`${table} rows=${d.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c}`);
    d.close();
  }
  for (const root of Object.keys(files)) console.log(`${root} ${fs.existsSync(at(root)) ? sha(fs.readFileSync(at(root))) : "MISSING"}`);
  for (const k of storeFiles) console.log(`media-store ${k} ${fs.existsSync(path.join(storeDir, k)) ? sha(fs.readFileSync(path.join(storeDir, k))) : "MISSING"}`);
}
