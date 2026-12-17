/**
 * OpenPaper L / Spectra 6 renderer (PIXD-173), native portrait 1200×1600.
 * Palette measurements: paperlesspaper/epdoptimize, spectra6, commit eda8588,
 * Apache-2.0 (https://github.com/paperlesspaper/epdoptimize). Format facts
 * supplied from offline firmware 9bc585d; no vendor firmware code used.
 *
 * Three independent inputs: allowed inks, mixing (kernel and scan), and tone.
 * Contrast pivots at sRGB mid grey before linear-light saturation/range mapping.
 * Gamut mapping reduces chroma only as far as the measured convex hull forces,
 * along the ray from the black/white neutral at the same panel luminance.
 * Quantization uses only an enclosing tetrahedron (black/white for greys):
 * unlike nearest RGB ink, this cannot introduce coloured speckles into greys.
 * Error diffuses in linear light so local ink averages reproduce mapped light;
 * carried error is bounded, preventing an impossible colour from staining later
 * rows. Kernels and serpentine scan are independent of palette and tone, so new
 * looks can reuse geometry, mapping, captioning and BMP encoding. No extra gamma.
 * Calibration numbers live in one table for physical panel comparisons.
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
  inks: [
    { name: "black", index: 0, rgb: [0x1f, 0x22, 0x26] },
    { name: "white", index: 6, rgb: [0xb9, 0xc7, 0xc9] },
    { name: "blue", index: 1, rgb: [0x23, 0x3f, 0x8e] },
    { name: "green", index: 2, rgb: [0x35, 0x56, 0x3a] },
    { name: "red", index: 3, rgb: [0x62, 0x20, 0x1e] },
    { name: "yellow", index: 5, rgb: [0xc1, 0xbb, 0x1e] },
  ],
  distance: [0.2126, 0.7152, 0.0722],
  errorLimit: 0.65,
  neutralTolerance: 0.00001,
  captionSize: 48,
  ring: 2,
});
const linear = (/** @type {number} */ v) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const LUT = Float32Array.from({ length: 256 }, (_, i) => linear(i / 255));
const INKS = CALIBRATION.inks.map((ink) => ({
  ...ink,
  light: ink.rgb.map((v) => LUT[v]),
}));

export const RENDERER_VERSION = 3;
export const CALIBRATION_HASH = createHash("sha256")
  .update(JSON.stringify(CALIBRATION))
  .digest("hex");
/** @typedef {"jarvis-judice-ninke"|"floyd-steinberg"|"atkinson"|"sierra-2"} Dither */
/** @typedef {{name: string, index: number, rgb: number[]}} Ink */
/** @typedef {{saturation?: number, contrast?: number}} Tone */
/** @typedef {{method?: Dither, serpentine?: boolean}} Mixing */
/** @typedef {{orientation?: 0|90|180|270, fit?: "fit"|"fill", focus?: import('./photo-layout.js').Box|null, saturation?: number, contrast?: number, dither?: Dither, serpentine?: boolean, caption_inset?: number, date?: import('./caption-text.js').DateMode, taken?: string, number?: string}} Options */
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
/** @param {number[]} a @param {number[]} b */
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** @param {number[]} a @param {number[]} b */
const sub = (a, b) => a.map((v, c) => v - b[c]);
/** @param {number[]} a @param {number[]} b */
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Precompute the small hull and all nondegenerate enclosing tetrahedra.
 * @param {Ink[]} inks @param {Tone} tone
 */
export function colourMapper(inks = CALIBRATION.inks, tone = {}) {
  const lights = inks.map((ink) => ink.rgb.map((v) => LUT[v]));
  const black = lights[inks.findIndex((ink) => ink.name === "black")];
  const white = lights[inks.findIndex((ink) => ink.name === "white")];
  if (!black || !white)
    throw new RangeError("inks need black and white anchors");
  const range = sub(white, black);
  const greyMask = inks.reduce(
    (mask, ink, i) =>
      mask | (["black", "white"].includes(ink.name) ? 1 << i : 0),
    0,
  );
  const saturation = tone.saturation ?? 1;
  const contrast = tone.contrast ?? 1;
  /** @type {{normal: number[], offset: number}[]} */
  const faces = [];
  /** @type {{ids: number[], origin: number[], inverse: number[][]}[]} */
  const tetrahedra = [];
  for (let a = 0; a < lights.length; a++)
    for (let b = a + 1; b < lights.length; b++)
      for (let c = b + 1; c < lights.length; c++) {
        let normal = cross(
          sub(lights[b], lights[a]),
          sub(lights[c], lights[a]),
        );
        let offset = dot(normal, lights[a]);
        const sides = lights.map((p) => dot(normal, p) - offset);
        if (sides.every((v) => v <= 1e-9) || sides.every((v) => v >= -1e-9)) {
          if (sides.some((v) => v > 1e-9)) {
            normal = normal.map((v) => -v);
            offset = -offset;
          }
          faces.push({ normal, offset });
        }
        for (let d = c + 1; d < lights.length; d++) {
          const u = sub(lights[b], lights[a]),
            v = sub(lights[c], lights[a]),
            w = sub(lights[d], lights[a]);
          const det = dot(u, cross(v, w));
          if (Math.abs(det) < 1e-10) continue;
          tetrahedra.push({
            ids: [a, b, c, d],
            origin: lights[a],
            inverse: [cross(v, w), cross(w, u), cross(u, v)].map((row) =>
              row.map((n) => n / det),
            ),
          });
        }
      }
  /** @param {number} r @param {number} g @param {number} b */
  return (r, g, b) => {
    // Perceptual mid grey (128), rather than 0.5 linear light (sRGB 188).
    const rgb = [r, g, b].map((v) =>
      linear(clamp((v / 255 - 0.5) * contrast + 0.5)),
    );
    const luma = dot(rgb, CALIBRATION.distance);
    const target = rgb.map(
      (v, c) => black[c] + clamp(luma + (v - luma) * saturation) * range[c],
    );
    const level = clamp(
      dot(sub(target, black), CALIBRATION.distance) /
        dot(range, CALIBRATION.distance),
    );
    const neutral = black.map((v, c) => v + level * range[c]);
    const chroma = sub(target, neutral);
    if (lights.length === 2) return { light: neutral, mask: greyMask };
    let scale = 1;
    for (const face of faces) {
      const outward = dot(face.normal, chroma);
      if (outward > 1e-12)
        scale = Math.min(
          scale,
          Math.max(0, (face.offset - dot(face.normal, neutral)) / outward),
        );
    }
    const light = neutral.map((v, c) => v + chroma[c] * scale);
    if (
      Math.max(...chroma.map(Math.abs)) * scale <
      CALIBRATION.neutralTolerance
    )
      return { light, mask: greyMask };
    for (const tetra of tetrahedra) {
      const delta = sub(light, tetra.origin);
      const weights = tetra.inverse.map((row) => dot(row, delta));
      if (
        weights.every((v) => v >= -1e-7) &&
        weights.reduce((sum, v) => sum + v, 0) <= 1 + 1e-7
      )
        return {
          light,
          mask: tetra.ids.reduce((mask, i) => mask | (1 << i), 0),
        };
    }
    throw new RangeError("mapped colour outside ink hull");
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
  if (o.fit !== undefined && !["fit", "fill"].includes(o.fit))
    throw new RangeError("invalid fit");
  return {
    orientation,
    saturation,
    contrast,
    inset,
    dither,
    serpentine,
    fit: o.fit ?? "fill",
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
  const lights = inks.map((ink) => ink.rgb.map((v) => LUT[v]));
  const errors = new Float32Array(width * 3 * 3);
  const pixels = new Uint8Array(width * height);
  // Repeated source colours (cards, skies, resized synthetic fixtures) share mapping.
  /** @type {Map<number, ReturnType<ReturnType<typeof colourMapper>>>} */
  const mapped = new Map();
  for (let y = 0; y < height; y++) {
    const step = (mixing.serpentine ?? true) && y & 1 ? -1 : 1;
    for (let k = 0; k < width; k++) {
      const x = step === 1 ? k : width - 1 - k,
        i = y * width + x,
        p = i * 3,
        e = (y % 3) * width * 3 + x * 3;
      const key = (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2];
      let target = mapped.get(key);
      if (!target) {
        target = map(rgb[p], rgb[p + 1], rgb[p + 2]);
        if (mapped.size < 65536) mapped.set(key, target);
      }
      const value = target.light.map(
        (v, c) =>
          v +
          Math.max(
            -CALIBRATION.errorLimit,
            Math.min(CALIBRATION.errorLimit, errors[e + c]),
          ),
      );
      let best = 0,
        distance = Infinity;
      for (let ink = 0; ink < inks.length; ink++) {
        if (!(target.mask & (1 << ink))) continue;
        let d = 0;
        for (let c = 0; c < 3; c++) d += (value[c] - lights[ink][c]) ** 2;
        if (d < distance) {
          distance = d;
          best = ink;
        }
      }
      pixels[i] = inks[best].index;
      for (let c = 0; c < 3; c++) {
        errors[e + c] = 0;
        const error = Math.max(
          -CALIBRATION.errorLimit,
          Math.min(CALIBRATION.errorLimit, value[c] - lights[best][c]),
        );
        for (const [dx, dy, weight] of kernel.taps) {
          const nx = x + dx * step;
          if (nx >= 0 && nx < width && y + dy < height)
            errors[((y + dy) % 3) * width * 3 + nx * 3 + c] +=
              (error * weight) / kernel.divisor;
        }
      }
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
 * @param {{fit: "fill"|"fit", focus: import('./photo-layout.js').Box|null}} s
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
