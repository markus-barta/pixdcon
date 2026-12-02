/**
 * The scene helper library (lib/pixoo-font.js, lib/pixoo-image.js) and the
 * Pixoo surface the scenes draw on. Ported from v1's device tests (PIXD-135):
 * the drawing assertions now run on the surface the controller hands to
 * render(); v1's HTTP driver tests went with v1.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { memoryPixooSurface } from "../helpers/pixoo-surface.js";
import { BITMAP_FONT, FONT_SPECS, measureText } from "../../lib/pixoo-font.js";
import { loadPixooImage, drawPixooImage } from "../../lib/pixoo-image.js";

test("Pixoo clipping keeps invalid coordinates from corrupting RGB channels", async () => {
  const surface = await memoryPixooSurface();
  for (const [x, y] of [[-1, 0], [64, 0], [0, 64], [1 / 3, 0], [0, 1 / 192], [NaN, 0]]) {
    surface._setPixel(x, y, 255, 200, 100);
    surface._blendPixel(x, y, 255, 200, 100);
  }
  assert.equal(surface.buf.some((value) => value !== 0), false);
  surface._setPixel(63, 63, 10, 20, 30);
  assert.deepEqual([...surface.buf.slice(-3)], [10, 20, 30]);
});

test("fractional Pixoo lines terminate and rasterize their integer endpoints", async () => {
  // In a child process with a deadline: a line that never ends must fail, not hang the run.
  const moduleUrl = new URL("../helpers/pixoo-surface.js", import.meta.url).href;
  const source = `import { memoryPixooSurface } from ${JSON.stringify(moduleUrl)};
    const d = await memoryPixooSurface();
    await d.drawLineRgba([0.9, 0], [1.1, 1], [47, 0, 0]);
    console.log(JSON.stringify([d.buf[0], d.buf[(64 + 1) * 3]]));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], { timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout), [47, 47]);
});

test("font measurement preserves unknown Unicode fallback and glyph spacing", async () => {
  assert.ok(Object.values(BITMAP_FONT).every((glyph) => glyph.length === FONT_SPECS.WIDTH * FONT_SPECS.HEIGHT));
  assert.equal(measureText("A😀B").width, 11);
  assert.equal(measureText("").width, 0);
  const surface = await memoryPixooSurface();
  assert.equal(await surface.drawTextRgbaAligned("A😀B", [0, 0], [255, 0, 0]), 11);
  assert.equal(surface.buf.slice(3 * 4, 3 * 7).some((value) => value !== 0), false);
});

test("German letters have glyphs of their own and draw without a gap (PIXD-126)", async () => {
  for (const ch of "äöüßÄÖÜẞ") {
    assert.ok(BITMAP_FONT[ch], `${ch}: glyph`);
    assert.notDeepEqual(BITMAP_FONT[ch], BITMAP_FONT[" "], `${ch}: not blank`);
  }
  assert.deepEqual(BITMAP_FONT["Ä"], BITMAP_FONT["ä"]);
  assert.deepEqual(BITMAP_FONT["Ö"], BITMAP_FONT["ö"]);
  assert.deepEqual(BITMAP_FONT["Ü"], BITMAP_FONT["ü"]);
  assert.deepEqual(BITMAP_FONT["ẞ"], BITMAP_FONT["ß"]);
  assert.equal(new Set(["ä", "ö", "ü", "ß", "a", "o", "u", "B"].map((ch) => BITMAP_FONT[ch].join(""))).size, 8);
  const surface = await memoryPixooSurface();
  assert.equal(await surface.drawTextRgbaAligned("bär", [0, 0], [255, 0, 0]), 11);
  // The middle cell (x 4..6) is the ä: dots on the top row, gap, three letter rows.
  const cell = [];
  for (let y = 0; y < 5; y++) for (let x = 4; x < 7; x++) cell.push(surface.buf[(y * 64 + x) * 3] === 255 ? 1 : 0);
  assert.deepEqual(cell, BITMAP_FONT["ä"]);
});

test("PNG decode failures propagate and alpha overlays clip correctly", async () => {
  await assert.rejects(loadPixooImage(Buffer.from("invalid PNG")));
  const png = await sharp(Buffer.from([255, 0, 0, 128, 0, 255, 0, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  }).png().toBuffer();
  const image = await loadPixooImage(png);
  assert.equal(image.channels, 4);
  const surface = await memoryPixooSurface();
  drawPixooImage(surface, image, 63, 63);
  assert.deepEqual([...surface.buf.slice(-3)], [128, 0, 0]);
});
