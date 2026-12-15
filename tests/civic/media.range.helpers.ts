import crypto from "node:crypto";
import type { Admin } from "./notify/helpers";

/** A live stored video for the range tests: an admin uploads a tiny MP4-shaped file, a second admin approves its captions (as media.video.test.ts). */
type Call = (who: Admin | null, method: string, url: string, body?: unknown) => Promise<{ status: number; json: any; text: string }>;
const M = "/api/v1/civic/media", V = "/api/v1/civic/videocast";
const box = (type: string, body: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
export function mp4(seconds: number): Buffer {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0isommp41", "latin1")), box("moov", box("mvhd", mvhd)), box("mdat", Buffer.from("not-a-picture"))]);
}
export async function liveVideo(base: string, call: Call, seconds: number): Promise<{ mediaUrl: string; bytes: Buffer; id: string }> {
  process.env.MEDIA_VIDEO_SERVING = "1";
  const { mkAdmin } = await import("./notify/helpers");
  const a = await mkAdmin(), b = await mkAdmin();
  const bytes = mp4(seconds);
  const t = await call(a, "POST", `${M}/uploads`, { purpose: "video", content_type: "video/mp4", filename: "v.mp4", size_bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
  await fetch(base + t.json.url, { method: "PUT", headers: { "content-type": "video/mp4" }, body: new Uint8Array(bytes) });
  await call(a, "POST", `${M}/uploads/${t.json.upload_id}/complete`);
  const id = (await call(a, "POST", `${M}/admin/library-videos`, { title_en: "How to read your result", credit: "People Pulse, 2026", confirm_neutral: true, confirm_rights: true, media_id: t.json.upload_id })).json.video_id as string;
  await call(a, "PUT", `${M}/admin/videos/${id}/captions/en`, { vtt: "WEBVTT\n\n00:00.000 --> 00:02.000\nWelcome.\n" });
  const read = (await call(b, "GET", `${M}/admin/videos/${id}/captions`)).json.captions_hash;
  await call(b, "POST", `${V}/admin/${id}/approve`, { captions_hash: read });
  const [item] = (await call(a, "GET", V)).json.items;
  return { mediaUrl: item.media_url as string, bytes, id };
}
