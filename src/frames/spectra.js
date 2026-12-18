/**
 * OpenPaper L / Spectra 6 renderer (PIXD-173), native portrait 1200×1600.
 * Palette measurements: paperlesspaper/epdoptimize, spectra6, commit eda8588,
 * Apache-2.0 (https://github.com/paperlesspaper/epdoptimize). Format facts
 * supplied from offline firmware 9bc585d; no vendor firmware code used.
 *
 * Three independent inputs: allowed inks, mixing (kernel and scan), and tone.
 * Contrast pivots at sRGB mid grey. Map perceptual lightness into the paper
 * range, then solve for continuous ink fractions in CIELAB (PIXD-183).
 * Diffuse the shortfall of each ink separately. A red/green mixture with
 * similar average RGB to grey cannot take the place of black/white dots.
 * Calibration affects the photo and ramps only. The BMP and its preview
 * always use the six original measured RGB values.
 * Captions follow dithering, Cormorant Garamond SemiBold Italic at 48 px em,
 * binary black with a white ring; no coloured or grey caption edge pixels.
 * Compose upright, turn counter-clockwise into the fixed portrait buffer.
 * CPU work belongs in render-worker.js, never the controller event loop.
 */
import sharp from "sharp";
import { createHash } from "node:crypto";
import { drawCoverage, measure } from "./caption-font.js";
import { captionText } from "./caption-text.js";
import { cleanFocus, intoBuffer, preparePhoto } from "./photo-layout.js";

export const WIDTH = 1200;
export const HEIGHT = 1600;
export const CALIBRATION = Object.freeze({
  // Effective mixing coordinates, separate from the BMP palette. Derived
  // from DEPG1330RTE133F5HP patches (paperlesspaper-docs 1c0dc71, 2026-11-10).
  // Start with each solid Lab. For chromatic inks add the 50:50 white-pair
  // residual (patch minus mean of solids), plus half the blue/green residual
  // for those two inks. Blend 3:1 with Lab of the preview RGB to temper
  // dependence on one panel measurement. Rounded to 0.01 Lab units.
  inks: [
    {
      name: "black",
      index: 0,
      rgb: [0x1f, 0x22, 0x26],
      mixLab: [15.9, 0.66, -9.17],
    },
    {
      name: "white",
      index: 6,
      rgb: [0xb9, 0xc7, 0xc9],
      mixLab: [78.26, -0.4, -2.6],
    },
    {
      name: "blue",
      index: 1,
      rgb: [0x23, 0x3f, 0x8e],
      mixLab: [34.75, 6.9, -47.09],
    },
    {
      name: "green",
      index: 2,
      rgb: [0x35, 0x56, 0x3a],
      mixLab: [41.06, -20.21, 25.26],
    },
    {
      name: "red",
      index: 3,
      rgb: [0x62, 0x20, 0x1e],
      mixLab: [34.05, 39.09, 19.02],
    },
    {
      name: "yellow",
      index: 5,
      rgb: [0xc1, 0xbb, 0x1e],
      mixLab: [75.15, -12.04, 78.05],
    },
  ],
  chromaFade: 12,
  warmth: 2,
  jitter: 0.12,
  captionSize: 48,
  ring: 2,
});
const linear = (/** @type {number} */ v) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const LUT = Float32Array.from({ length: 256 }, (_, i) => linear(i / 255));
const INKS = CALIBRATION.inks;

export const RENDERER_VERSION = 4;
export const CALIBRATION_HASH = createHash("sha256")
  .update(JSON.stringify(CALIBRATION))
  .digest("hex");
/** @typedef {"jarvis-judice-ninke"|"floyd-steinberg"|"atkinson"|"sierra-2"} Dither */
/** @typedef {{name: string, index: number, rgb: number[], mixLab?: number[]}} Ink */
/** @typedef {{saturation?: number, contrast?: number}} Tone */
/** @typedef {{method?: Dither, serpentine?: boolean}} Mixing */
/** @typedef {{orientation?: 0|90|180|270, fit?: "fit"|"fill"|"smart", crop?: import("./smart-crop.js").Rect|null, focus?: import('./photo-layout.js').Box|null, saturation?: number, contrast?: number, dither?: Dither, serpentine?: boolean, caption_inset?: number, orientation_label?: string, date?: import('./caption-text.js').DateMode, taken?: string, number?: string}} Options */
const KERNELS = Object.freeze({
  "jarvis-judice-ninke": {
    divisor: 48,
    taps: [
      [1, 0, 7],
      [2, 0, 5],
      [-2, 1, 3],
      [-1, 1, 5],
      [0, 1, 7],
      [1, 1, 5],
      [2, 1, 3],
      [-2, 2, 1],
      [-1, 2, 3],
      [0, 2, 5],
      [1, 2, 3],
      [2, 2, 1],
    ],
  },
  "floyd-steinberg": {
    divisor: 16,
    taps: [
      [1, 0, 7],
      [-1, 1, 3],
      [0, 1, 5],
      [1, 1, 1],
    ],
  },
  atkinson: {
    divisor: 8,
    taps: [
      [1, 0, 1],
      [2, 0, 1],
      [-1, 1, 1],
      [0, 1, 1],
      [1, 1, 1],
      [0, 2, 1],
    ],
  },
  "sierra-2": {
    divisor: 16,
    taps: [
      [1, 0, 4],
      [2, 0, 3],
      [-2, 1, 1],
      [-1, 1, 2],
      [0, 1, 3],
      [1, 1, 2],
      [2, 1, 1],
    ],
  },
});
/** @param {number} v */
const clamp = (v) => Math.max(0, Math.min(1, v));
/** @param {number} t */
function smooth(t) {
  const x = clamp(t);
  return x * x * (3 - 2 * x);
}

// Linear sRGB → CIELAB, D65. Keep the linear toe for shadow detail.
/** @param {number} t */
const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
/** @param {number} r @param {number} g @param {number} b */
function lab(r, g, b) {
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** Project each ink onto the black-to-white axis and a chroma vector.
 * Two adjacent vectors span a hue sector. At the shared boundary the
 * departing ink's fraction goes to zero, so neighbouring recipes agree.
 * @param {Ink[]} inks @param {Tone} tone
 */
export function colourMapper(inks = CALIBRATION.inks, tone = {}) {
  const lights = inks.map((ink) => ink.rgb.map((v) => LUT[v]));
  const coords = inks.map(({ mixLab }, i) => {
    const [r, g, b] = lights[i];
    return mixLab ?? lab(r, g, b);
  });
  const black = inks.findIndex((ink) => ink.name === "black");
  const white = inks.findIndex((ink) => ink.name === "white");
  if (black < 0 || white < 0)
    throw new RangeError("inks need black and white anchors");
  const low = coords[black],
    high = coords[white];
  const span = high[0] - low[0];
  const colours = coords
    .map(([l, a, b], i) => {
      const level = (l - low[0]) / span;
      const x = a - low[1] - level * (high[1] - low[1]);
      const y = b - low[2] - level * (high[2] - low[2]);
      return { i, level, x, y, angle: Math.atan2(y, x) };
    })
    .filter(({ i }) => i !== black && i !== white)
    .sort((a, b) => a.angle - b.angle);
  const sectors = colours
    .map((u, i) => {
      const v = colours[(i + 1) % colours.length];
      return { u, v, det: u.x * v.y - u.y * v.x };
    })
    .filter(({ det }) => det > 1e-8);
  const saturation = tone.saturation ?? 1;
  const contrast = tone.contrast ?? 1;
  const input = Float64Array.from({ length: 256 }, (_, v) =>
    linear(clamp((v / 255 - 0.5) * contrast + 0.5)),
  );

  /** @param {number} r @param {number} g @param {number} b */
  return (r, g, b) => {
    const [l, a, z] = lab(input[r], input[g], input[b]);
    const t = clamp(l / 100);
    /** @type {number[]} */
    const coverage = new Array(inks.length).fill(0);
    coverage[black] = 1 - t;
    coverage[white] = t;

    // Fade weak colour more strongly in shadows, where camera noise would
    // otherwise print isolated coloured dots. Compensate a little of the
    // cool paper cast in highlights under the same fade (greys stay B/W).
    // Treat up to C*=6 as noise below L*=20, tapering to C*=1 by L*=45.
    const noise = 1 + 5 * (1 - smooth((l - 20) / 25));
    const fade = smooth(
      (Math.sqrt(a * a + z * z) - noise) / CALIBRATION.chromaFade,
    );
    const gain = (saturation * fade * span) / 100;
    const bStar = z + CALIBRATION.warmth * t * t;
    if (gain > 0 && t > 0 && t < 1) {
      for (const { u, v, det } of sectors) {
        const m = (gain * (a * v.y - bStar * v.x)) / det;
        const n = (gain * (bStar * u.x - a * u.y)) / det;
        if (m < 0 || n < 0) continue;
        // Substitute chromatic inks for equal-lightness amounts of black
        // and white. Roll off the last 20% of gamut smoothly so that even
        // a saturated gradient retains variation along the same hue.
        const w = m * u.level + n * v.level;
        const k = m * (1 - u.level) + n * (1 - v.level);
        const demand = Math.max(w / t, k / (1 - t));
        const scale =
          demand <= 0.8 ? 1 : (1 - 0.2 / (1 + (demand - 0.8) / 0.2)) / demand;
        coverage[black] = Math.max(0, 1 - t - scale * k);
        coverage[white] = Math.max(0, t - scale * w);
        coverage[u.i] = m * scale;
        coverage[v.i] = n * scale;
        break;
      }
    }
    // Linear light remains the expected area average of the PNG preview.
    const light = [0, 0, 0];
    for (let i = 0; i < inks.length; i++)
      for (let c = 0; c < 3; c++) light[c] += coverage[i] * lights[i][c];
    return { light, coverage };
  };
}

/** @param {Options} o */
function settings(o) {
  const orientation = o.orientation ?? 0,
    saturation = o.saturation ?? 1,
    contrast = o.contrast ?? 1,
    inset = o.caption_inset ?? 36;
  const dither = o.dither ?? "jarvis-judice-ninke",
    serpentine = o.serpentine ?? true;
  if (![0, 90, 180, 270].includes(orientation))
    throw new RangeError("invalid orientation");
  if (
    !Number.isFinite(saturation) ||
    saturation < 0 ||
    saturation > 2 ||
    !Number.isFinite(contrast) ||
    contrast < 0.5 ||
    contrast > 1.5 ||
    !Number.isInteger(inset) ||
    inset < 0 ||
    inset > 240
  )
    throw new RangeError("invalid Spectra tone or inset");
  if (!Object.hasOwn(KERNELS, dither) || typeof serpentine !== "boolean")
    throw new RangeError("invalid Spectra mixing");
  if (o.fit !== undefined && !["fit", "fill", "smart"].includes(o.fit))
    throw new RangeError("invalid fit");
  return {
    orientation,
    saturation,
    contrast,
    inset,
    dither,
    serpentine,
    fit: o.fit ?? "fill",
    crop: o.crop,
    focus: cleanFocus(o.focus),
  };
}

/** Independent palette, mixing and tone; geometry belongs to the caller.
 * @param {Buffer|Uint8Array} rgb @param {number} width @param {number} height
 * @param {{inks?: Ink[], mixing?: Mixing, tone?: Tone}} [config]
 */
export function ditherSpectra(
  rgb,
  width,
  height,
  { inks = CALIBRATION.inks, mixing = {}, tone = {} } = {},
) {
  if (rgb.length !== width * height * 3)
    throw new RangeError("RGB size mismatch");
  const kernel = KERNELS[mixing.method ?? "jarvis-judice-ninke"];
  if (!kernel) throw new RangeError("invalid dither");
  const map = colourMapper(inks, tone);
  const count = inks.length;
  const errors = new Float32Array(3 * width * count);
  const pixels = new Uint8Array(width * height);
  // Repeated source colours (cards, skies, resized synthetic fixtures) share mapping.
  /** @type {Map<number, number[]>} */
  const mapped = new Map();
  let seed = 123;
  for (let y = 0; y < height; y++) {
    const step = (mixing.serpentine ?? true) && y & 1 ? -1 : 1;
    for (let k = 0; k < width; k++) {
      const x = step === 1 ? k : width - 1 - k,
        i = y * width + x,
        p = i * 3,
        e = ((y % 3) * width + x) * count;
      const key = (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2];
      let coverage = mapped.get(key);
      if (!coverage) {
        coverage = map(rgb[p], rgb[p + 1], rgb[p + 2]).coverage;
        if (mapped.size < 65536) mapped.set(key, coverage);
      }

      // Print the ink with the largest outstanding share. Small repeatable
      // threshold jitter breaks periodic patterns on smooth ramps. It never
      // enters the error itself. Drop debt for absent inks at colour edges.
      let best = 0,
        largest = -Infinity;
      for (let j = 0; j < count; j++) {
        if (coverage[j] === 0) {
          errors[e + j] = 0;
          continue;
        }
        errors[e + j] += coverage[j];
        seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
        const score = errors[e + j] + (CALIBRATION.jitter * seed) / 4294967296;
        if (score > largest) {
          best = j;
          largest = score;
        }
      }
      pixels[i] = inks[best].index;
      errors[e + best]--;
      for (const [dx, dy, weight] of kernel.taps) {
        const nx = x + dx * step;
        if (nx < 0 || nx >= width || y + dy >= height) continue;
        const next = (((y + dy) % 3) * width + nx) * count;
        const amount = weight / kernel.divisor;
        for (let j = 0; j < count; j++)
          errors[next + j] += errors[e + j] * amount;
      }
      errors.fill(0, e, e + count);
    }
  }
  return pixels;
}
/** @param {Options} s */
const ditherConfig = (s) => ({
  mixing: { method: s.dither, serpentine: s.serpentine },
  tone: { saturation: s.saturation, contrast: s.contrast },
});

/** @param {Uint8Array} picture @param {number} w @param {number} h @param {string} text @param {number} inset @param {boolean} right */
function caption(picture, w, h, text, inset, right) {
  if (!text) return;
  const size = CALIBRATION.captionSize;
  const width = Math.min(w - 2 * inset, Math.ceil(measure(text, size)) + 8);
  const height = 68;
  const ink = new Float32Array(width * height);
  drawCoverage(ink, width, height, text, size, 4, 48);
  const x0 = right ? w - inset - width : inset;
  const y0 = h - inset - height;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (ink[y * width + x] < 0.25) continue;
      for (let dy = -CALIBRATION.ring; dy <= CALIBRATION.ring; dy++)
        for (let dx = -CALIBRATION.ring; dx <= CALIBRATION.ring; dx++) {
          const px = x0 + x + dx;
          const py = y0 + y + dy;
          if (px >= inset && py >= inset && px < w - inset && py < h - inset)
            picture[py * w + px] = 6;
        }
    }
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (ink[y * width + x] >= 0.25) picture[(y0 + y) * w + x0 + x] = 0;
}

/** Top-down BITMAPINFOHEADER, 16 entries, high nibble is left pixel. @param {Uint8Array} pixels */
export function encodeBmp(pixels) {
  if (pixels.length !== WIDTH * HEIGHT)
    throw new RangeError("panel size mismatch");
  const bmp = Buffer.alloc(118 + (WIDTH * HEIGHT) / 2);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(118, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(WIDTH, 18);
  bmp.writeInt32LE(-HEIGHT, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(4, 28);
  bmp.writeUInt32LE((WIDTH * HEIGHT) / 2, 34);
  bmp.writeUInt32LE(16, 46);
  const legal = new Set(INKS.map((ink) => ink.index));
  for (const { index, rgb } of INKS) {
    const p = 54 + index * 4;
    bmp[p] = rgb[2];
    bmp[p + 1] = rgb[1];
    bmp[p + 2] = rgb[0];
  }
  for (let i = 0; i < pixels.length; i += 2) {
    if (!legal.has(pixels[i]) || !legal.has(pixels[i + 1]))
      throw new RangeError("illegal ink");
    bmp[118 + i / 2] = (pixels[i] << 4) | pixels[i + 1];
  }
  return bmp;
}

/** Decode errors alone count towards skipping; worker/caching failures do not.
 * @param {Buffer|string} input @param {number} w @param {number} h
 * @param {{fit: "fill"|"fit"|"smart", crop?: import("./smart-crop.js").Rect|null, focus: import('./photo-layout.js').Box|null}} s
 */
async function photoRaster(input, w, h, s) {
  try {
    const { pipeline, width, height } = await preparePhoto(input, w, h, s);
    const rgb = await pipeline
      .flatten({ background: "#ffffff" })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer();
    return { rgb, width, height };
  } catch {
    throw Object.assign(new Error("Photo could not be decoded"), {
      code: "PHOTO_DECODE_FAILED",
    });
  }
}

/** @param {Buffer|string} input @param {Options} [options] */
export async function renderSpectra(input, options = {}) {
  const s = settings(options);
  const sideways = s.orientation === 90 || s.orientation === 270;
  const w = sideways ? HEIGHT : WIDTH;
  const h = sideways ? WIDTH : HEIGHT;
  const { rgb, width, height } = await photoRaster(input, w, h, s);
  const photo = ditherSpectra(rgb, width, height, ditherConfig(s));
  const picture = new Uint8Array(w * h).fill(6);
  const ox = Math.floor((w - width) / 2);
  const oy = Math.floor((h - height) / 2);
  for (let y = 0; y < height; y++)
    picture.set(photo.subarray(y * width, (y + 1) * width), (oy + y) * w + ox);
  caption(
    picture,
    w,
    h,
    captionText(options.date ?? "off", options.taken ?? ""),
    s.inset,
    false,
  );
  caption(picture, w, h, options.number ?? "", s.inset, true);
  return encodeBmp(intoBuffer(picture, w, h, s.orientation, WIDTH, HEIGHT));
}

/** Six flat inks, grey and synthetic skin ramps, 1 px border, asymmetric corner rulers. @param {Options} [options] */
export async function renderSpectraCard(options = {}) {
  const s = settings(options);
  const sideways = s.orientation === 90 || s.orientation === 270;
  const w = sideways ? HEIGHT : WIDTH;
  const h = sideways ? WIDTH : HEIGHT;
  const picture = new Uint8Array(w * h).fill(6);
  const flatH = Math.floor(h / 3);
  for (let y = 0; y < flatH; y++)
    for (let x = 0; x < w; x++)
      picture[y * w + x] = INKS[Math.min(5, Math.floor((x * 6) / w))].index;
  const rgb = Buffer.alloc(w * (h - flatH) * 3);
  for (let y = 0; y < h - flatH; y++)
    for (let x = 0; x < w; x++) {
      const t = x / (w - 1);
      const p = (y * w + x) * 3;
      const skin = y >= (h - flatH) / 2;
      const low = skin ? [65, 34, 24] : [0, 0, 0];
      const high = skin ? [255, 222, 191] : [255, 255, 255];
      for (let c = 0; c < 3; c++)
        rgb[p + c] = Math.round(low[c] + t * (high[c] - low[c]));
    }
  picture.set(ditherSpectra(rgb, w, h - flatH, ditherConfig(s)), w * flatH);
  for (let x = 0; x < w; x++) {
    picture[x] = 0;
    picture[(h - 1) * w + x] = 0;
  }
  for (let y = 0; y < h; y++) {
    picture[y * w] = 0;
    picture[y * w + w - 1] = 0;
  }
  for (let corner = 0; corner < 4; corner++) {
    const right = corner & 1;
    const bottom = corner & 2;
    // White backing keeps each black ruler visible even over the black ink
    // field or the dark end of a ramp. Leave the outer 1 px border intact.
    for (let y = 1; y <= 144; y++)
      for (let x = 1; x <= 144; x++)
        picture[(bottom ? h - 1 - y : y) * w + (right ? w - 1 - x : x)] = 6;
    for (let n = 1; n <= 80 + corner * 20; n++)
      for (const inset of [10, 20, 36, 50]) {
        picture[
          (bottom ? h - 1 - inset : inset) * w + (right ? w - 1 - n : n)
        ] = 0;
        picture[
          (bottom ? h - 1 - n : n) * w + (right ? w - 1 - inset : inset)
        ] = 0;
      }
  }
  // OpenPaper adds direction marks; raw renderer calibration goldens stay stable.
  if (options.orientation_label) {
    const cx = Math.floor(w / 2);
    const top = Math.floor(h / 2) - 130;
    for (let y = top - 24; y < top + 252; y++)
      picture.fill(6, y * w + cx - 320, y * w + cx + 320);
    for (let y = 0; y < 120; y++) {
      const half = y < 48 ? y : 12;
      picture.fill(0, (top + y) * w + cx - half, (top + y) * w + cx + half + 1);
    }
    for (const [line, text] of [
      "THIS WAY UP",
      options.orientation_label.toUpperCase(),
    ].entries()) {
      const ink = new Float32Array(640 * 64);
      const size = Math.min(48, 624 / measure(text, 1));
      drawCoverage(
        ink,
        640,
        64,
        text,
        size,
        Math.max(0, (640 - measure(text, size)) / 2),
        48,
      );
      for (let y = 0; y < 64; y++)
        for (let x = 0; x < 640; x++)
          if (ink[y * 640 + x] >= 0.25)
            picture[(top + 124 + line * 60 + y) * w + cx - 320 + x] = 0;
    }
  }
  return encodeBmp(intoBuffer(picture, w, h, s.orientation, WIDTH, HEIGHT));
}

/** Same face-focused crop in every quarter; labels use binary caption inks.
 * Comparison uses current contrast/scan and fixed JJN/Sierra 2 × saturation 1/1.3.
 * @param {Buffer|string} input @param {Options} [options]
 */
export async function renderSpectraComparison(input, options = {}) {
  const s = settings(options);
  const sideways = s.orientation === 90 || s.orientation === 270;
  const w = sideways ? HEIGHT : WIDTH,
    h = sideways ? WIDTH : HEIGHT;
  const qw = w / 2,
    qh = h / 2;
  const { rgb, width, height } = await photoRaster(input, qw, qh, s);
  const picture = new Uint8Array(w * h).fill(6);
  for (let quarter = 0; quarter < 4; quarter++) {
    const method = quarter < 2 ? "jarvis-judice-ninke" : "sierra-2";
    const saturation = quarter % 2 ? 1.3 : 1;
    const photo = ditherSpectra(rgb, width, height, {
      mixing: { method, serpentine: s.serpentine },
      tone: { saturation, contrast: s.contrast },
    });
    const tile = new Uint8Array(qw * qh).fill(6);
    const ox = Math.floor((qw - width) / 2),
      oy = Math.floor((qh - height) / 2);
    for (let y = 0; y < height; y++)
      tile.set(photo.subarray(y * width, (y + 1) * width), (oy + y) * qw + ox);
    caption(
      tile,
      qw,
      qh,
      `${quarter < 2 ? "Jarvis–Judice–Ninke" : "Sierra 2"} / ${saturation}`,
      s.inset,
      false,
    );
    const x0 = (quarter % 2) * qw,
      y0 = Math.floor(quarter / 2) * qh;
    for (let y = 0; y < qh; y++)
      picture.set(tile.subarray(y * qw, (y + 1) * qw), (y + y0) * w + x0);
  }
  return encodeBmp(intoBuffer(picture, w, h, s.orientation, WIDTH, HEIGHT));
}

/** Preview uses exactly the measured palette, and remains in panel buffer orientation. @param {Buffer} bmp */
export async function spectraPreview(bmp) {
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3);
  const palette = new Map(INKS.map((ink) => [ink.index, ink.rgb]));
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    const index = i & 1 ? bmp[118 + (i >> 1)] & 15 : bmp[118 + (i >> 1)] >> 4;
    const colour = palette.get(index);
    if (!colour) throw new Error("illegal BMP ink");
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = colour[c];
  }
  return sharp(rgb, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
    .png()
    .toBuffer();
}
