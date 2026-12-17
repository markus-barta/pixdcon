import assert from "node:assert/strict";
import test from "node:test";
import {
  CALIBRATION,
  colourMapper,
  ditherSpectra,
} from "../../src/frames/spectra.js";

const linear = (/** @type {number} */ v) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const lights = new Map(
  CALIBRATION.inks.map((ink) => [
    ink.index,
    ink.rgb.map((v) => linear(v / 255)),
  ]),
);
const kernels = /** @type {const} */ ([
  "jarvis-judice-ninke",
  "floyd-steinberg",
  "atkinson",
  "sierra-2",
]);
/** @param {number[]} rgb @param {number} [w] @param {number} [h] */
function solid(rgb, w = 128, h = 128) {
  const data = Buffer.alloc(w * h * 3);
  for (let i = 0; i < data.length; i += 3) data.set(rgb, i);
  return data;
}
/** Independent measured-light average, never a renderer golden.
 * @param {Uint8Array} pixels @param {number} w @param {number} x0 @param {number} y0 @param {number} [size]
 */
function average(pixels, w, x0, y0, size = 32) {
  const sum = [0, 0, 0];
  for (let y = y0; y < y0 + size; y++)
    for (let x = x0; x < x0 + size; x++) {
      const ink = lights.get(pixels[y * w + x]);
      assert.ok(ink, "only legal inks");
      for (let c = 0; c < 3; c++) sum[c] += ink[c] / (size * size);
    }
  return sum;
}

for (const method of kernels)
  for (const serpentine of [false, true]) {
    test(`Spectra properties: ${method}, serpentine ${serpentine}: greys use black and white`, () => {
      const w = 256,
        h = 96,
        data = Buffer.alloc(w * h * 3);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          data.fill(x, (y * w + x) * 3, (y * w + x + 1) * 3);
      const pixels = ditherSpectra(data, w, h, {
        mixing: { method, serpentine },
      });
      assert.ok(
        pixels.filter((v) => v !== 0 && v !== 6).length / pixels.length < 0.001,
      );
      for (const grey of [48, 96, 128, 176, 224]) {
        const p = ditherSpectra(solid([grey, grey, grey]), 128, 128, {
          mixing: { method, serpentine },
        });
        const white = p.filter((v) => v === 6).length / p.length;
        // Atkinson deliberately carries only 6/8 of error; its tone error is bounded.
        assert.ok(
          Math.abs(white - linear(grey / 255)) <
            (method === "atkinson" ? 0.13 : 0.018),
          `${grey}: white share ${white}`,
        );
      }
    });
    test(`Spectra properties: ${method}, serpentine ${serpentine}: saturated area cannot stain neutral rows`, () => {
      for (const colour of [
        [0, 0, 255],
        [255, 0, 0],
        [0, 255, 0],
        [150, 180, 215],
        [224, 172, 140],
      ]) {
        const w = 128,
          h = 160,
          data = solid([128, 128, 128], w, h);
        data.set(solid(colour, w, 64));
        const pixels = ditherSpectra(data, w, h, {
          mixing: { method, serpentine },
        });
        assert.ok(pixels.subarray(68 * w).every((v) => v === 0 || v === 6));
        const expected = colourMapper()(128, 128, 128).light;
        for (const row of [68, 100, 128]) {
          const mean = average(pixels, w, 48, row);
          assert.ok(
            mean.every((v, c) => Math.abs(v - expected[c]) < 0.04),
            `${colour}: recovery ${mean}`,
          );
        }
      }
    });
    test(`Spectra properties: ${method}, serpentine ${serpentine}: 32x32 blocks reproduce mapped grey, skin, sky and foliage`, () => {
      const colours = [
        [48, 48, 48],
        [128, 128, 128],
        [224, 224, 224],
        [224, 172, 140],
        [160, 110, 80],
        [150, 180, 215],
        [90, 135, 185],
        [65, 110, 50],
        [100, 140, 75],
      ];
      for (const rgb of colours) {
        const pixels = ditherSpectra(solid(rgb), 128, 128, {
          mixing: { method, serpentine },
        });
        const target = colourMapper()(
          .../** @type {[number,number,number]} */ (rgb),
        ).light;
        for (let y = 16; y <= 80; y += 32)
          for (let x = 16; x <= 80; x += 32) {
            const mean = average(pixels, 128, x, y);
            assert.ok(
              mean.every(
                (v, c) =>
                  Math.abs(v - target[c]) <
                  (method === "atkinson" ? 0.07 : 0.025),
              ),
              `${rgb}: ${mean} vs ${target}`,
            );
          }
      }
    });
  }

test("Spectra properties: contrast pivots at perceptual mid grey and keeps shadow detail", () => {
  const black = lights.get(0),
    white = lights.get(6);
  assert.ok(black && white);
  const means = [32, 64, 96, 128].map((grey) => {
    const pixels = ditherSpectra(solid([grey, grey, grey]), 128, 128, {
      tone: { contrast: 1.2 },
    });
    return average(pixels, 128, 48, 48).map(
      (v, c) => (v - black[c]) / (white[c] - black[c]),
    );
  });
  assert.ok(means[1][1] > 0.008, "64 grey retains shadow detail");
  assert.ok(means[2][1] > means[1][1] + 0.02);
  assert.ok(
    Math.abs(means[3][1] - linear(128 / 255)) < 0.015,
    "mid grey stays put",
  );
});

test("Spectra properties: ink set, mixing and tone are independent", () => {
  const rgb = solid([150, 180, 215], 64, 64);
  const inks = CALIBRATION.inks.filter(
    (ink) => ink.name === "black" || ink.name === "white",
  );
  const bw = ditherSpectra(rgb, 64, 64, { inks });
  assert.ok(bw.every((v) => v === 0 || v === 6));
  const normal = ditherSpectra(rgb, 64, 64);
  assert.notDeepEqual(normal, bw);
  assert.notDeepEqual(
    normal,
    ditherSpectra(rgb, 64, 64, { mixing: { method: "atkinson" } }),
  );
  assert.notDeepEqual(
    normal,
    ditherSpectra(rgb, 64, 64, { mixing: { serpentine: false } }),
  );
  assert.notDeepEqual(
    normal,
    ditherSpectra(rgb, 64, 64, { tone: { saturation: 1.3 } }),
  );
});
