import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CALIBRATION, renderPixels } from "../../src/frames/spectra.js";
import { CONTRAST_KEPT, CONTRAST_LOST, contrastKept, inks, tone, withinReach } from "../../src/frames/mixtures.js";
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
/** A scene of soft shapes, light to dark, in the light of one colour. @param {number[]} light linear RGB @param {number} [size] */
function litBy(light, size = 192) {
  const w = size, h = size;
  const pixels = new Uint8Array(3 * w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const grey = 0.32 + 0.26 * Math.sin(x / 17) * Math.cos(y / 13) + 0.05 * Math.sin((x + y) / 5);
      for (let c = 0; c < 3; c++) pixels[3 * (y * w + x) + c] = Math.round(255 * Math.min(1, grey * light[c]) ** (1 / 2.2));
    }
  return { rgb: pixels, width: w, height: h };
}
/** How well the lightness of 8 by 8 dots goes with the scene's: 1 is all of it. @param {ReturnType<typeof litBy>} scene @param {Uint8Array} dots */
function match({ rgb: pixels, width: w, height: h }, dots) {
  const slot = new Map(CALIBRATION.inks.map(({ index }, i) => [index, i]));
  /** @type {Array<[number, number]>} */
  const pairs = [];
  for (let y = 0; y < h; y += 8)
    for (let x = 0; x < w; x += 8) {
      let [a, b] = [0, 0];
      for (let j = 0; j < 8; j++)
        for (let i = 0; i < 8; i++) {
          const at = (y + j) * w + x + i;
          a += pixels[3 * at] + pixels[3 * at + 1] + pixels[3 * at + 2];
          b += inks[slot.get(dots[at]) ?? 0][0];
        }
      pairs.push([a, b]);
    }
  const [ma, mb] = [0, 1].map((k) => pairs.reduce((sum, pair) => sum + pair[k], 0) / pairs.length);
  let [ab, aa, bb] = [0, 0, 0];
  for (const [a, b] of pairs) {
    ab += (a - ma) * (b - mb);
    aa += (a - ma) ** 2;
    bb += (b - mb) ** 2;
  }
  return ab / Math.sqrt(aa * bb);
}

test("Spectra (PIXD-216): a photo in violet light keeps its light and dark with every research method; its colour gives way evenly, along its hue", () => {
  // As strong as in the photo this was found with: its red, green and blue are 0.26, 0.02 and 0.79 where it is light.
  const violet = litBy([0.45, 0.035, 1.35]);
  for (const dither of /** @type {const} */ (["feedback", "balance", "print"]))
    for (const look of ["natural", "vivid"]) {
      const kept = contrastKept(tone({ ...violet, saturation: look === "vivid" ? 1.3 : 1 }, dither, 63));
      assert.ok(kept < CONTRAST_LOST - 0.05, `${look} ${dither} keeps ${kept.toFixed(2)} by itself`);
      const share = match(violet, renderPixels(violet.rgb, violet.width, violet.height, { look, dither, prepare: "mixtures", brightness: look === "vivid" ? 1.2 : 1 }));
      assert.ok(share > 0.95, `${look} ${dither}: ${share.toFixed(3)}`);
    }
  const target = () => tone({ ...violet, saturation: 1.3 }, "feedback", 63);
  const [before, after] = [target(), target()];
  assert.ok(withinReach(after) === after && contrastKept(before) < CONTRAST_LOST, `it kept ${contrastKept(before).toFixed(2)}`);
  assert.ok(contrastKept(after) >= CONTRAST_KEPT - 0.02);
  assert.deepEqual(after.lab[0], before.lab[0], "its lightness is as it was");
  const hue = (/** @type {typeof before} */ of, /** @type {number} */ i) => Math.atan2(of.lab[2][i] + 2.6, of.lab[1][i] - 0.92);
  const size = (/** @type {typeof before} */ of, /** @type {number} */ i) => Math.hypot(of.lab[1][i] - 0.92, of.lab[2][i] + 2.6);
  for (let i = 5; i < before.lab[0].length; i += 1009) {
    assert.ok(Math.abs(hue(after, i) - hue(before, i)) < 0.15, `hue at ${i}`);
    assert.ok(size(after, i) < size(before, i) && size(after, i) > 5, "less colour, not none");
  }
});

test("Spectra (PIXD-216): a photo keeps as much of its colour as its light and dark allow, though less colour does not always keep more of them", () => {
  for (const colour of [[210, 70, 200], [190, 80, 210]]) {
    const target = tone({ rgb: Uint8Array.from({ length: 3 * 1200 * 160 }, (_, i) => colour[i % 3] + 32 * (2 * ((Math.floor(i / 3) % 1200) / 1199) - 1)), width: 1200, height: 160, saturation: 1.3 }, "feedback", 63);
    const before = target.lab.map((plane) => plane.slice());
    assert.ok(contrastKept(target) < CONTRAST_LOST);
    withinReach(target);
    const share = (target.lab[1][600] - 0.92) / (before[1][600] - 0.92);
    assert.ok(share > 0.6 && share < 0.95, `${colour}: it keeps ${share.toFixed(2)} of it`);
    assert.ok(contrastKept(target) > CONTRAST_KEPT - 0.03, `${colour}: its light and dark are there: ${contrastKept(target).toFixed(2)}`);
  }
});

test("Spectra (PIXD-216): one light row or column more or less, wherever it is, is not what a photo is judged by", () => {
  const kept = [300, 301, 302, 303].flatMap((line) => [true, false].map((across) => {
    const scene = litBy([0.45, 0.035, 1.35], 640);
    for (let k = 0; k < 640; k++) scene.rgb.fill(255, 3 * (across ? line * 640 + k : k * 640 + line), 3 * (across ? line * 640 + k : k * 640 + line) + 3);
    return contrastKept(tone({ ...scene, saturation: 1 }, "feedback", 63));
  }));
  assert.ok(Math.max(...kept) - Math.min(...kept) < 0.03, kept.map((one) => one.toFixed(3)).join(" "));
});

test("Spectra (PIXD-216): a photo that keeps its contrast is not touched: grey, warm, blue and green light, and a scene of many colours", () => {
  const w = 192, h = 192;
  /** A soft ramp of one colour from side to side, as large as the panel, so that a sample of it is looked at. @param {number[]} middle @param {number} by */
  const ramp = (middle, by) => ({ rgb: Uint8Array.from({ length: 3 * 1200 * 160 }, (_, i) => middle[i % 3] + by * (2 * ((Math.floor(i / 3) % 1200) / 1199) - 1)), width: 1200, height: 160 });
  /** A photo of 2:3 as it is fitted, 1067 wide: green from side to side, a light edge on the right that carries much of its contrast. */
  const edge = { rgb: Uint8Array.from({ length: 3 * 1067 * 160 }, (_, i) => { const x = Math.floor(i / 3) % 1067; return x >= 1014 ? 245 : [45, 100, 70][i % 3] + 25 * ((2 * x) / 1066 - 1); }), width: 1067, height: 160 };
  const many = { rgb: Uint8Array.from({ length: 3 * w * h }, (_, i) => { const [x, y, c] = [Math.floor(i / 3) % w, Math.floor(i / 3 / w), i % 3]; return 128 + 70 * Math.sin(x / 23 + 2 * c) + 40 * Math.cos(y / 19 + c); }), width: w, height: h };
  for (const [name, scene] of Object.entries({ grey: litBy([1, 1, 1]), warm: litBy([1, 0.72, 0.5]), blue: litBy([0.55, 0.75, 1]), green: litBy([0.7, 1, 0.6]), "blue ramp": ramp([130, 190, 220], 15), "flat green ramp": ramp([115, 130, 40], 8), "rose ramp": ramp([215, 105, 115], 24), edge, many })) {
    const target = tone({ ...scene, saturation: 1.3 }, "feedback", 63);
    const before = target.lab.map((plane) => plane.slice());
    withinReach(target);
    assert.deepEqual(target.lab, before, name);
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
