/**
 * The small pictures the page gets of a cached OpenPaper render (PIXD-190;
 * src/frames/openpaper-admin.js `picture`), made for real: a synthetic
 * photo through the real renderer and the real preview decoder. The view is
 * the panel from a distance (the dots blended), the crop is the panel's ink
 * dots as they are, both upright by the frame's buffer turn.
 *
 * The frames API contract (test/contract/frames-api.test.js) pins the routes
 * with a stand-in preview; this pins what the pictures hold.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { OpenPaperAdmin, SAMPLE_DOTS, SAMPLE_LONG_SIDE } from "../../src/frames/openpaper-admin.js";
import { CALIBRATION, HEIGHT, WIDTH, renderSpectra, spectraPreview } from "../../src/frames/spectra.js";

/** A synthetic photo: a colour ramp, red to the left and blue to the right, darker towards the bottom. */
async function photo() {
  const [w, h] = [600, 800];
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const light = 1 - (0.6 * y) / h;
      rgb[(y * w + x) * 3] = Math.round(255 * (1 - x / w) * light);
      rgb[(y * w + x) * 3 + 1] = Math.round(120 * light);
      rgb[(y * w + x) * 3 + 2] = Math.round(255 * (x / w) * light);
    }
  return sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

test("Spectra samples: a cached render's view is the panel from a distance, its crop the ink dots as they are, both upright by the turn; one derivation serves both", async () => {
  const bmp = await renderSpectra(await photo(), { fit: "fill", dither: "jarvis-judice-ninke", date: "off" });
  assert.equal(bmp.length, 118 + (WIDTH * HEIGHT) / 2);
  let previews = 0;
  let reads = 0;
  const key = "a".repeat(64);
  // What `picture` needs of the delivery part: one cache entry and the preview decoder.
  const op = {
    cache: {
      entries: new Map([[key, { key, geometry: "g" }]]),
      get: async (/** @type {string} */ asked, /** @type {string} */ geometry) => {
        reads += 1;
        return asked === key && geometry === "g" ? bmp : null;
      },
    },
    deps: {
      render: {
        spectraPreview: async (/** @type {Buffer} */ bytes) => {
          previews += 1;
          return spectraPreview(bytes);
        },
      },
    },
  };
  const admin = new OpenPaperAdmin(/** @type {any} */ (op));

  // Asked for at once, as a page does for one sample: one read and one decode for the view and the dots.
  const [view, dots] = await Promise.all([admin.picture(key, false, 0), admin.picture(key, true, 0)]);
  assert.deepEqual([previews, reads], [1, 1]);
  const viewMeta = await sharp(view).metadata();
  assert.deepEqual([viewMeta.format, viewMeta.width, viewMeta.height], ["webp", (SAMPLE_LONG_SIDE * 3) / 4, SAMPLE_LONG_SIDE]);
  const dotsMeta = await sharp(dots).metadata();
  assert.deepEqual([dotsMeta.format, dotsMeta.width, dotsMeta.height], ["png", SAMPLE_DOTS, SAMPLE_DOTS]);
  assert.ok(view.length < 200_000 && dots.length < 4000, `${view.length} and ${dots.length} bytes: small pictures`);

  // The crop is the panel's own dots: every pixel is one of the six inks, exactly, and more than one of them.
  const inks = new Set(CALIBRATION.inks.map((ink) => ink.rgb.join(",")));
  const raw = await sharp(dots).removeAlpha().raw().toBuffer();
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 3) seen.add(`${raw[i]},${raw[i + 1]},${raw[i + 2]}`);
  assert.ok([...seen].every((colour) => inks.has(colour)), [...seen].join(" "));
  assert.ok(seen.size >= 2, "a mixture of inks, not a flat patch");
  // … and it is the render's dots at the place the page shows: the same pixels as the full preview there.
  const full = await sharp(await spectraPreview(bmp)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const [left, top] = [Math.round(full.info.width * 0.5 - SAMPLE_DOTS / 2), Math.round(full.info.height * 0.41 - SAMPLE_DOTS / 2)];
  const expected = Buffer.alloc(raw.length);
  for (let y = 0; y < SAMPLE_DOTS; y++) full.data.copy(expected, y * SAMPLE_DOTS * 3, ((top + y) * full.info.width + left) * 3, ((top + y) * full.info.width + left + SAMPLE_DOTS) * 3);
  assert.deepEqual(raw, expected);

  // The view blends the dots: it has far more colours than six, and keeps the photo's layout (red left, blue right).
  const small = await sharp(view).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const mean = (/** @type {number} */ x0, /** @type {number} */ x1) => {
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = 0; y < small.info.height; y++)
      for (let x = x0; x < x1; x++, n++) for (let c = 0; c < 3; c++) sum[c] += small.data[(y * small.info.width + x) * 3 + c];
    return sum.map((value) => value / n);
  };
  const [leftSide, rightSide] = [mean(0, 80), mean(small.info.width - 80, small.info.width)];
  assert.ok(leftSide[0] > leftSide[2] + 10 && rightSide[2] > rightSide[0] + 10, `left ${leftSide.map(Math.round)} right ${rightSide.map(Math.round)}`);
  const colours = new Set();
  for (let i = 0; i < small.data.length; i += 3) colours.add((small.data[i] << 16) | (small.data[i + 1] << 8) | small.data[i + 2]);
  assert.ok(colours.size > 500, `${colours.size} colours: the dots are blended`);

  // Asked again: from memory. Turned: a picture of its own, lying across, the red now at the top.
  await admin.picture(key, false, 0);
  assert.deepEqual([previews, reads], [1, 1]);
  const turned = await sharp(await admin.picture(key, false, 90)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([turned.info.width, turned.info.height, previews], [SAMPLE_LONG_SIDE, (SAMPLE_LONG_SIDE * 3) / 4, 2]);
  const band = (/** @type {number} */ y0, /** @type {number} */ y1) => {
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = y0; y < y1; y++) for (let x = 0; x < turned.info.width; x++, n++) for (let c = 0; c < 3; c++) sum[c] += turned.data[(y * turned.info.width + x) * 3 + c];
    return sum.map((value) => value / n);
  };
  const [topBand, bottomBand] = [band(0, 80), band(turned.info.height - 80, turned.info.height)];
  assert.ok(topBand[0] > topBand[2] + 10 && bottomBand[2] > bottomBand[0] + 10, `a quarter turn clockwise: top ${topBand.map(Math.round)} bottom ${bottomBand.map(Math.round)}`);
  const across = await sharp(await admin.picture(key, true, 90)).metadata();
  assert.deepEqual([across.width, across.height, previews], [SAMPLE_DOTS, SAMPLE_DOTS, 2]);

  // A render that is not in the cache (never there, or evicted since) is no picture; nothing is kept for it.
  await assert.rejects(admin.picture("b".repeat(64), false, 0), { code: "unknown_render" });
  op.cache.entries.set("c".repeat(64), { key: "c".repeat(64), geometry: "other" });
  await assert.rejects(admin.picture("c".repeat(64), true, 0), { code: "unknown_render" });
  assert.equal(admin.derived.size, 2);
  assert.equal(admin.deriving.size, 0);
});
