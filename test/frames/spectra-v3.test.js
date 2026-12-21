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
    // Natural mixes with Feedback (PIXD-193), which places all six inks, in a grey too (as Feedback does wherever
    // it is chosen); the classic looks make a grey of black and white alone.
    if (look === "natural") {
      assert.deepEqual([...greys].sort(), [0, 1, 2, 3, 5, 6], "Natural with Feedback");
      const calibrated = renderPixels(stripes, 112, 64, { look, dither: "jarvis-judice-ninke", prepare: "calibrated" });
      assert.deepEqual([...new Set(calibrated.filter((_, i) => i % 112 >= 96))].sort(), [0, 6], "Natural with calibrated JJN");
    } else assert.equal(greys.size, look === "ink" || look === "poster" ? 1 : 2, look);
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
  // The renderer's own base (a render that names neither a look nor a method) is the classic method on the
  // calibrated inks, as it always was; a look that is named brings its method, and a method named with it wins.
  const classic = /** @type {const} */ ({ dither: "jarvis-judice-ninke", prepare: "calibrated" });
  assert.deepEqual(base, renderPixels(rgb, width, height, classic));
  assert.deepEqual(renderPixels(rgb, width, height, { look: "natural" }), renderPixels(rgb, width, height, { dither: "feedback" }));
  assert.deepEqual(renderPixels(rgb, width, height, { look: "natural" }), renderPixels(rgb, width, height, { look: "natural", dither: "feedback", prepare: "mixtures" }));
  assert.notDeepEqual(renderPixels(rgb, width, height, { look: "natural" }), base);
  assert.deepEqual(renderPixels(rgb, width, height, { look: "natural", ...classic }), base);
  assert.deepEqual(renderPixels(rgb, width, height, { look: "vivid" }), renderPixels(rgb, width, height, { look: "vivid", ...classic }), "Vivid is as it was");
  for (const options of [
    { look: "vivid" },
    { brightness: 0.9 },
    { optimize: true },
    { inks: "original" },
  ])
    assert.notDeepEqual(renderPixels(rgb, width, height, options), base);
});

test("Spectra comparison (research, B1): Feedback, Balance and Print, then the method until now when the photo's own is one of the three; no quarter repeats a method", async () => {
  const { default: sharp } = await import("sharp");
  const { renderSpectraComparison, WIDTH, HEIGHT } = await import("../../src/frames/spectra.js");
  const { comparisonMethods } = await import("../../src/frames/looks.js");
  const { preparePhoto } = await import("../../src/frames/photo-layout.js");
  const { readOpenPaperBmp } = await import("../helpers/openpaper-frame.js");
  // The quarters by rule: the photo's own method last, unless it is one of the first three.
  assert.deepEqual(comparisonMethods("atkinson"), ["feedback", "balance", "print", "atkinson"]);
  for (const own of RESEARCH) assert.deepEqual(comparisonMethods(own), ["feedback", "balance", "print", "jarvis-judice-ninke"], own);
  for (const own of METHODS) assert.equal(new Set(comparisonMethods(own)).size, 4, own);
  // A synthetic photo with colour and tone to mix: the methods differ on it.
  const [w, h] = [300, 400];
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      raw[(y * w + x) * 3] = Math.round(40 + (200 * x) / w);
      raw[(y * w + x) * 3 + 1] = Math.round(60 + (150 * y) / h);
      raw[(y * w + x) * 3 + 2] = Math.round(220 - (160 * x) / w);
    }
  const source = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const [qw, qh] = [WIDTH / 2, HEIGHT / 2];
  const { pipeline, width, height } = await preparePhoto(source, qw, qh, { fit: "fill", focus: null });
  const rgbQuarter = await pipeline.flatten({ background: "#ffffff" }).removeAlpha().toColourspace("srgb").raw().toBuffer();
  assert.deepEqual([width, height], [qw, qh]);
  // The frame's (and the photo's) method is Feedback.
  const pixels = readOpenPaperBmp(await renderSpectraComparison(source, { comparison: "research", dither: "feedback", orientation: 0, date: "off" }));
  const quarter = (/** @type {number} */ q) => {
    const part = new Uint8Array(qw * qh);
    for (let y = 0; y < qh; y++) part.set(pixels.subarray((y + Math.floor(q / 2) * qh) * WIDTH + (q % 2) * qw, (y + Math.floor(q / 2) * qh) * WIDTH + (q % 2) * qw + qw), y * qw);
    return part;
  };
  const differing = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => {
    let n = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
    return n;
  };
  const feedback = renderPixels(rgbQuarter, qw, qh, { dither: "feedback" });
  const until = renderPixels(rgbQuarter, qw, qh, { dither: "jarvis-judice-ninke", prepare: "calibrated" });
  // The first quarter is Feedback, the last the method until now on the calibrated inks: the same pixels as a render
  // of that alone, but for the label drawn over them.
  const labelFirst = differing(quarter(0), feedback);
  const labelLast = differing(quarter(3), until);
  assert.ok(labelFirst > 300 && labelFirst < 20_000, `only the label differs in the first quarter: ${labelFirst}`);
  assert.ok(labelLast > 300 && labelLast < 20_000, `only the label differs in the last quarter: ${labelLast}`);
  // It is not Feedback a second time (round 1: the same pixels as the first quarter, labelled "Current").
  assert.ok(differing(quarter(3), feedback) > 100_000, "the last quarter is another method's picture");
  assert.ok(differing(quarter(3), quarter(0)) > 100_000);
  // Its label names the method: a longer word than "Feedback", so more of the quarter is label. (Both words hold
  // a "d", the glyph the caption font's data could not be read for: neither label was drawn at all before.)
  assert.ok(labelLast > labelFirst * 1.4, `"Jarvis–Judice–Ninke" (${labelLast}) is a longer label than "Feedback" (${labelFirst})`);
  // Every label is in the lower left of its quarter, where the quarters' labels go.
  const q3 = quarter(3);
  for (let i = 0; i < q3.length; i++) if (q3[i] !== until[i]) assert.ok(Math.floor(i / qw) > qh - 140 && i % qw < 440, `label pixel at ${i % qw}, ${Math.floor(i / qw)}`);
});
