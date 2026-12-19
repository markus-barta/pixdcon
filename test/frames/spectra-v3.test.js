import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { renderPixels } from "../../src/frames/spectra.js";
import { LOOKS, METHODS, RESEARCH } from "../../src/frames/looks.js";

const width = 120,
  height = 160;
const rgb = Buffer.from(
  Array.from(
    { length: width * height * 3 },
    (_, i) =>
      ((i % 360) * 0.55 + (i % 3) * 78 + Math.floor(i / 360) * 0.78) & 255,
  ),
);
// Generated independently with PIXD-175 (09a0e98) tone → separate →
// diffuse → search, then translating slots to panel codes.
const references = new Map([
  [
    "feedback",
    "cf495193c4301b05d64678050fec3267a98bbed91f64bad430f6a0559640f209",
  ],
  [
    "balance",
    "56d6c75daa17e882c26c0a09419c1dc8cefc17089861183073909e6aff802a3d",
  ],
  ["print", "6d3900d5c61ba79b4790aa66f74b1b29960893c33618d2a92798f34c3021a188"],
]);
test("Spectra v3: repeatability, research parity and mixture preparation", () => {
  for (const name of METHODS) {
    const dither = /** @type {import("../../src/frames/spectra.js").Dither} */ (
      name
    );
    const pixels = renderPixels(rgb, width, height, { dither });
    assert.deepEqual(pixels, renderPixels(rgb, width, height, { dither }));
    if (references.has(name))
      assert.equal(
        createHash("sha256").update(pixels).digest("hex"),
        references.get(name),
      );
    else
      assert.notDeepEqual(
        renderPixels(rgb, width, height, { dither, prepare: "mixtures" }),
        pixels,
      );
  }
});
test("Spectra looks: allowed inks, flat poster and drawing, restricted searches, tone", () => {
  const colours = Buffer.from([
    0, 0, 0, 255, 255, 255, 230, 20, 20, 245, 245, 12, 22, 44, 240, 20, 220, 24,
    128, 128, 128,
  ]);
  const stripes = Buffer.alloc(112 * 64 * 3);
  for (let i = 0; i < 112 * 64; i++) {
    const p = Math.floor((i % 112) / 16) * 3;
    colours.copy(stripes, 3 * i, p, p + 3);
  }
  for (const look of LOOKS) {
    const pixels = renderPixels(stripes, 112, 64, { look });
    const inks =
      look === "bw" || look === "ink"
        ? [0, 6]
        : look === "twotone"
          ? [0, 3, 6]
          : look === "twotone-warm"
            ? [0, 3, 5, 6]
            : [0, 1, 2, 3, 5, 6];
    assert.deepEqual([...new Set(pixels)].sort(), inks, look);
    const greys = new Set(pixels.filter((_, i) => i % 112 >= 96));
    assert.equal(greys.size, look === "ink" || look === "poster" ? 1 : 2, look);
  }
  for (const method of RESEARCH) {
    const dither = /** @type {import("../../src/frames/spectra.js").Dither} */ (
      method
    );
    for (const options of [
      { look: "twotone", accent: "blue" },
      { inks: "custom", custom_inks: ["blue"] },
    ]) {
      const dots = renderPixels(stripes, 112, 64, { ...options, dither });
      assert.deepEqual([...new Set(dots)].sort(), [0, 1, 6], method);
    }
  }
  const base = renderPixels(rgb, width, height, {});
  for (const options of [
    { look: "vivid" },
    { brightness: 0.9 },
    { optimize: true },
    { inks: "original" },
  ])
    assert.notDeepEqual(renderPixels(rgb, width, height, options), base);
});
