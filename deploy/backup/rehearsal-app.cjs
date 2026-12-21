// SYNTHETIC sign-in and report-with-photo check for backup/rebuild-rehearsal.sh (S-273), run with `node -` inside the throw-away app container.
//   node - seed             signs in as the demo persona "resident_verified" (CIVIC_DEMO_PERSONAS=1, local host only), uploads a synthetic PNG,
//                           reports a synthetic issue with it, and prints "issue=<id>" and "media=<id>"
//   node - open <issue> <media>   signs in again (a new session on the restored account), opens the report and its photo, and prints one line
//                           per fact. The photo line holds the sha256 of the bytes the app serves: it must be the same before and after.
// Uses only the app's own HTTP routes on 127.0.0.1 inside the container. No real person, no real photo, no real key.
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const base = "http://127.0.0.1:3000/api/v1/civic";

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
// an 8x8 RGB picture of random noise: a valid PNG that shows nobody
function syntheticPng() {
  const w = 8, h = 8, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) crypto.randomBytes(w * 3).copy(raw, y * (w * 3 + 1) + 1);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
async function call(method, path, token, body, headers = {}) {
  const res = await fetch(base + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...headers }, body });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${buf.toString("utf8").slice(0, 200)}`);
  return buf;
}
const json = (b) => JSON.parse(b.toString("utf8"));
async function signIn() {
  const out = json(await call("POST", "/demo/login", null, JSON.stringify({ persona: "resident_verified" }), { "content-type": "application/json" }));
  if (!out.token) throw new Error("the demo sign-in gave no session");
  return out;
}
(async () => {
  const mode = process.argv[2];
  const me = await signIn();
  if (mode === "seed") {
    const up = json(await call("POST", "/issues/media", me.token, syntheticPng(), { "content-type": "image/png" }));
    const ref = String(up.ref || "");
    if (!ref.startsWith("media:")) throw new Error("the upload gave no media reference: " + JSON.stringify(up));
    const rep = json(await call("POST", "/issues", me.token, JSON.stringify({ category: "roads", village_lgd: "DEMO-V-KLR", description_en: "SYNTHETIC rehearsal report: pothole outside the school", photo_ref: ref }), { "content-type": "application/json" }));
    if (!rep.id || rep.merged) throw new Error("the synthetic report was not created: " + JSON.stringify(rep));
    console.log(`issue=${rep.id}`);
    console.log(`media=${ref.slice("media:".length)}`);
  } else if (mode === "open") {
    const [issue, media] = process.argv.slice(3);
    const mine = json(await call("GET", "/issues/mine/" + issue, me.token));
    if (!mine.has_photo || mine.photo_media_id !== media) throw new Error("the report does not point at its photo: " + JSON.stringify({ has_photo: mine.has_photo, photo_media_id: mine.photo_media_id }));
    const photo = await call("GET", "/issues/media/" + media, me.token);
    console.log("signed in as the synthetic persona resident_verified: a new session on the restored account, and its own report opened");
    console.log(`report ${issue} category=${mine.category} has_photo=${mine.has_photo}`);
    console.log(`report photo bytes=${photo.length} sha256=${crypto.createHash("sha256").update(photo).digest("hex")}`);
  } else throw new Error("usage: node - seed | node - open <issue> <media>");
})().catch((e) => { console.error("rehearsal-app: " + e.message); process.exit(1); });
