// Independent decoding of every delivered buffer, including the correspondence
// between the sealed key and the repeated native regions of the two trials.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import sharp from "sharp";
import { main, pathFor } from "./cases.mjs";
import { dir, full, shortlist, origins } from "./panel.mjs";
import { inspect, centres, compare } from "./compare.mjs";
import { preview } from "./bmp.mjs";

let bmps = 0,
  pngs = 0;
function decode(name) {
  const b = readFileSync(join(dir, name + ".bmp"));
  assert.equal(b.length, 960118);
  assert.equal(b.readUInt16LE(0), 0x4d42);
  assert.deepEqual(
    [2, 10, 14, 18, 22, 26, 30, 34, 46].map((i) => b.readInt32LE(i)),
    [960118, 118, 40, 1200, -1600, 262145, 0, 960000, 16],
  );
  const px = Buffer.alloc(1920000),
    ink = [0, 2, 3, 4, -1, 5, 1];
  for (let i = 0; i < px.length; i++) {
    const v = b[118 + (i >> 1)];
    const k = ink[i % 2 ? v & 15 : v >> 4];
    if (!(k >= 0)) throw Error("Invalid nibble");
    px[i] = k;
  }
  bmps++;
  return px;
}
const key = JSON.parse(readFileSync(join(dir, "key.json")));
for (const name of main) {
  for (const m of full) {
    assert.ok(decode(name + "-" + m).equals(readFileSync(pathFor(name, m))));
  }
  const [x, y] = centres[name];
  for (const m of inspect) {
    const base = join(compare, name, m + "-");
    const data = await sharp(base + "full.png")
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(data.info.width, 1200);
    assert.equal(data.info.height, 1600);
    assert.ok(data.data.equals(preview(readFileSync(pathFor(name, m)))));
    const crop = await sharp(base + "crop.png")
      .raw()
      .toBuffer();
    assert.equal(crop.length, 480 * 480 * 3);
    for (let row = 0; row < 480; row++) {
      const start = ((y - 240 + row) * 1200 + x - 240) * 3;
      assert.ok(
        crop
          .subarray(row * 1440, (row + 1) * 1440)
          .equals(data.data.subarray(start, start + 1440)),
      );
    }
    for (const [suffix, w, h] of [
      ["40cm", 1200, 1600],
      ["1m", 480, 640],
      ["3m", 160, 213],
    ]) {
      const { info } = await sharp(base + suffix + ".png")
        .raw()
        .toBuffer({ resolveWithObject: true });
      assert.equal(info.width, w);
      assert.equal(info.height, h);
    }
    pngs += 5;
  }
  if (!Object.hasOwn(origins, name)) continue;
  const card = decode("blind-" + name),
    [ox, oy] = origins[name];
  const mapping = Array.from("ABCD", (k) => key[name][k]);
  assert.ok(
    new Set(mapping).size === 4 && mapping.every((m) => shortlist.includes(m)),
  );
  for (let q = 0; q < 4; q++) {
    const source = readFileSync(pathFor(name, mapping[q]));
    const offset = (q >> 1) * 800 * 1200 + (q % 2) * 600;
    for (let y = 0; y < 800; y++)
      for (let x = 0; x < 600; x++) {
        const value = card[offset + 1200 * y + x];
        if (y >= 12 && y < 70 && x >= 12 && x < 58) {
          if (value > 1) throw Error("Bad label");
        } else if (value !== source[(oy + y) * 1200 + ox + x])
          throw Error("Card/key mismatch");
      }
  }
}
console.log(
  bmps,
  "validated stock BMPs including two blind cards,",
  pngs,
  "verified PNGs",
);
