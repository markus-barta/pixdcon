/**
 * OpenPaper L / Spectra 6 renderer (PIXD-173), native portrait 1200×1600.
 * Palette measurements: paperlesspaper/epdoptimize, spectra6, commit eda8588,
 * Apache-2.0 (https://github.com/paperlesspaper/epdoptimize). Format facts
 * supplied from offline firmware 9bc585d; no vendor firmware code used.
 *
 * Shared EXIF/crop/focus geometry with Inkplate. Tone/saturation in linear
 * sRGB, then map black and white into the measured panel range per channel.
 * Serpentine Floyd–Steinberg conserves error in linear RGB: light averages
 * linearly, unlike gamma-encoded RGB; weighted distance favours luminance.
 * No extra gamma: the sRGB transfer and measured range already supply tone
 * mapping. All calibration numbers live in CALIBRATION for panel comparison.
 * Captions follow dithering, Cormorant Garamond SemiBold Italic at 48 px em,
 * binary black with a white ring; no coloured or grey caption edge pixels.
 * Compose upright, turn counter-clockwise into the fixed portrait buffer.
 * CPU work belongs in render-worker.js, never the controller event loop.
 */
import sharp from "sharp";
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

/** @typedef {{orientation?: 0|90|180|270, fit?: "fit"|"fill", focus?: import('./photo-layout.js').Box|null, saturation?: number, contrast?: number, caption_inset?: number, date?: import('./caption-text.js').DateMode, taken?: string, number?: string}} Options */
/** @param {Options} o */
function settings(o) {
  const orientation = o.orientation ?? 0;
  if (![0, 90, 180, 270].includes(orientation))
    throw new RangeError("invalid orientation");
  const saturation = o.saturation ?? 1;
  const contrast = o.contrast ?? 1;
  const inset = o.caption_inset ?? 36;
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
  if (o.fit !== undefined && !["fit", "fill"].includes(o.fit))
    throw new RangeError("invalid fit");
  return {
    orientation,
    saturation,
    contrast,
    inset,
    fit: o.fit ?? "fill",
    focus: cleanFocus(o.focus),
  };
}

/** @param {Buffer|Uint8Array} rgb @param {number} width @param {number} height @param {number} saturation @param {number} contrast */
export function ditherSpectra(
  rgb,
  width,
  height,
  saturation = 1,
  contrast = 1,
) {
  if (rgb.length !== width * height * 3)
    throw new RangeError("RGB size mismatch");
  const work = new Float32Array(rgb.length);
  const black = INKS[0].light;
  const white = INKS[1].light;
  for (let i = 0; i < rgb.length; i += 3) {
    const luma =
      LUT[rgb[i]] * CALIBRATION.distance[0] +
      LUT[rgb[i + 1]] * CALIBRATION.distance[1] +
      LUT[rgb[i + 2]] * CALIBRATION.distance[2];
    for (let c = 0; c < 3; c++) {
      const tone =
        (luma + (LUT[rgb[i + c]] - luma) * saturation - 0.5) * contrast + 0.5;
      work[i + c] =
        black[c] + Math.max(0, Math.min(1, tone)) * (white[c] - black[c]);
    }
  }
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const step = y & 1 ? -1 : 1;
    for (let k = 0; k < width; k++) {
      const x = step === 1 ? k : width - 1 - k;
      const i = y * width + x;
      const p = i * 3;
      let best = INKS[0];
      let distance = Infinity;
      for (const ink of INKS) {
        let d = 0;
        for (let c = 0; c < 3; c++)
          d += CALIBRATION.distance[c] * (work[p + c] - ink.light[c]) ** 2;
        if (d < distance) {
          distance = d;
          best = ink;
        }
      }
      pixels[i] = best.index;
      for (let c = 0; c < 3; c++) {
        const error = work[p + c] - best.light[c];
        if (x + step >= 0 && x + step < width)
          work[p + step * 3 + c] += (error * 7) / 16;
        if (y + 1 < height) {
          if (x - step >= 0 && x - step < width)
            work[p + (width - step) * 3 + c] += (error * 3) / 16;
          work[p + width * 3 + c] += (error * 5) / 16;
          if (x + step >= 0 && x + step < width)
            work[p + (width + step) * 3 + c] += error / 16;
        }
      }
    }
  }
  return pixels;
}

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

/** @param {Buffer|string} input @param {Options} [options] */
export async function renderSpectra(input, options = {}) {
  const s = settings(options);
  const sideways = s.orientation === 90 || s.orientation === 270;
  const w = sideways ? HEIGHT : WIDTH;
  const h = sideways ? WIDTH : HEIGHT;
  const { pipeline, width, height } = await preparePhoto(input, w, h, s);
  const rgb = await pipeline
    .flatten({ background: "#ffffff" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer();
  const photo = ditherSpectra(rgb, width, height, s.saturation, s.contrast);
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
  picture.set(
    ditherSpectra(rgb, w, h - flatH, s.saturation, s.contrast),
    w * flatH,
  );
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
