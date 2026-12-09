/**
 * A stand-in map background for CI:   npx tsx tests/tooling/basemap-fixture.ts <file>
 *
 * The real tile archive (docs/BASEMAP.md) is large and not in git, so the browser tests that need "a background is installed" were always
 * skipped in CI. This writes a valid PMTiles v3 archive with no map data: one blank tile at zoom 0, which the maps never request.
 * Point BASEMAP_FILE at it. It proves the app's handling of an installed background, NOT how real tiles are drawn.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function emptyPmtiles(): Buffer {
  const HEADER = 127;
  const root = Buffer.from([1, 0, 1, 1, 1]); // one entry: tile id 0, run length 1, length 1, offset 0 (stored as offset + 1)
  const meta = Buffer.from("{}");
  const tile = Buffer.from([0]);
  const h = Buffer.alloc(HEADER);
  h.write("PMTiles", 0, "ascii");
  h[7] = 3;
  const offsets = [HEADER, root.length, HEADER + root.length, meta.length, 0, 0, HEADER + root.length + meta.length, tile.length, 1, 1, 1];
  offsets.forEach((v, i) => h.writeBigUInt64LE(BigInt(v), 8 + i * 8)); // root, metadata, leaf and tile data (offset, length), then the three tile counts
  h.set([1, 1, 1, 1, 0, 0], 96); // clustered, no compression (directories, tiles), MVT, min and max zoom 0
  [76.7, 12.6, 84.8, 19.95].forEach((deg, i) => h.writeInt32LE(Math.round(deg * 1e7), 102 + i * 4));
  return Buffer.concat([h, root, meta, tile]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = process.argv[2];
  if (!out) { console.error("usage: tsx tests/tooling/basemap-fixture.ts <file>"); process.exit(2); }
  if (fs.existsSync(out)) { console.error(`${out} exists: not overwriting it`); process.exit(2); }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, emptyPmtiles());
}
