/**
 * The caption font of the e-ink pictures (PIXD-136): Cormorant Garamond
 * SemiBold Italic, the iPad frame's date face (SIL OFL 1.1,
 * vendor/fonts/caption/OFL.txt), drawn as grey coverage.
 *
 * The glyph outlines and the kerning come from vendor/fonts/caption/caption.json,
 * which dev/caption-font.js writes from the TTF. This module rasterises
 * them itself: quadratic outlines flattened to lines, non-zero winding, 8
 * sub-scanlines per pixel row with exact horizontal coverage. Pure
 * arithmetic, so the same text gives the same coverage on every platform, and
 * no font library or fontconfig is needed at runtime.
 *
 * Owner: frames worker.
 */

import { readFileSync } from "node:fs";

/**
 * @typedef {object} CaptionFontFile
 * @property {number} unitsPerEm
 * @property {number} capHeight
 * @property {number} ascender
 * @property {number} descender
 * @property {Record<string, {a: number, d: string}>} glyphs
 * @property {Record<string, number>} kerning
 */

/** @type {CaptionFontFile} */
const FONT = JSON.parse(
  readFileSync(new URL("../../vendor/fonts/caption/caption.json", import.meta.url), "utf8"),
);

/** Sub-scanlines per pixel row. */
const SUB = 8;
/** Line segments per quadratic curve. */
const CURVE_STEPS = 8;

/** A character the font lacks is drawn as this one. */
const FALLBACK = " ";

/** @typedef {[number, number, number, number]} Edge x0, y0, x1, y1 */

/** @type {Map<string, number[][]>} outline per character: contours of x, y pairs, font units, y down */
const outlines = new Map();

/** @param {string} char */
function glyphOf(char) {
  return FONT.glyphs[char] ?? FONT.glyphs[FALLBACK];
}

/**
 * The flattened contours of a character.
 * @param {string} char
 * @returns {number[][]}
 */
function outline(char) {
  const known = outlines.get(char);
  if (known) return known;
  const tokens = glyphOf(char).d.match(/[MLQZ]|-?\d+(?:\.\d+)?/g) ?? [];
  /** @type {number[][]} */
  const contours = [];
  /** @type {number[]} */
  let contour = [];
  let i = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const command = tokens[i++];
    if (command === "M") {
      if (contour.length) contours.push(contour);
      contour = [num(), num()];
    } else if (command === "L") {
      contour.push(num(), num());
    } else if (command === "Q") {
      const x0 = contour[contour.length - 2];
      const y0 = contour[contour.length - 1];
      const cx = num();
      const cy = num();
      const x1 = num();
      const y1 = num();
      for (let s = 1; s <= CURVE_STEPS; s++) {
        const t = s / CURVE_STEPS;
        const u = 1 - t;
        contour.push(u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1);
      }
    } else if (command === "Z") {
      if (contour.length) contours.push(contour);
      contour = [];
    }
  }
  if (contour.length) contours.push(contour);
  outlines.set(char, contours);
  return contours;
}

/**
 * Pen positions of the characters, in font units from the start.
 * @param {string} text
 * @returns {{chars: string[], pens: number[], advance: number}}
 */
function layout(text) {
  const chars = [...text];
  /** @type {number[]} */
  const pens = [];
  let pen = 0;
  chars.forEach((char, k) => {
    pens.push(pen);
    pen += glyphOf(char).a;
    const next = chars[k + 1];
    if (next !== undefined) pen += FONT.kerning[char + next] ?? 0;
  });
  return { chars, pens, advance: pen };
}

/**
 * Width of a text at a size (the em, in pixels).
 * @param {string} text @param {number} size
 */
export function measure(text, size) {
  return (layout(text).advance * size) / FONT.unitsPerEm;
}

/** Cap height at a size, in pixels. */
export function capHeight(/** @type {number} */ size) {
  return (FONT.capHeight * size) / FONT.unitsPerEm;
}

/**
 * Add the coverage (0 none … 1 full) of a text to a buffer.
 * @param {Float32Array} coverage width × height
 * @param {number} width @param {number} height
 * @param {string} text @param {number} size the em, in pixels
 * @param {number} x pen start @param {number} baseline y of the baseline
 */
export function drawCoverage(coverage, width, height, text, size, x, baseline) {
  const scale = size / FONT.unitsPerEm;
  const { chars, pens } = layout(text);
  /** @type {Edge[]} */
  const edges = [];
  chars.forEach((char, k) => {
    const ox = x + pens[k] * scale;
    for (const contour of outline(char)) {
      const n = contour.length / 2;
      for (let p = 0; p < n; p++) {
        const q = (p + 1) % n;
        const y0 = baseline + contour[2 * p + 1] * scale;
        const y1 = baseline + contour[2 * q + 1] * scale;
        if (y0 === y1) continue;
        edges.push([ox + contour[2 * p] * scale, y0, ox + contour[2 * q] * scale, y1]);
      }
    }
  });
  if (!edges.length) return;
  let top = Infinity;
  let bottom = -Infinity;
  for (const [, y0, , y1] of edges) {
    top = Math.min(top, y0, y1);
    bottom = Math.max(bottom, y0, y1);
  }
  const rowFrom = Math.max(0, Math.floor(top));
  const rowTo = Math.min(height, Math.ceil(bottom));
  /** @type {{x: number, w: number}[]} */
  const crossings = [];
  for (let row = rowFrom; row < rowTo; row++) {
    for (let s = 0; s < SUB; s++) {
      const sy = row + (s + 0.5) / SUB;
      crossings.length = 0;
      for (const [x0, y0, x1, y1] of edges) {
        const up = y0 < y1;
        const lo = up ? y0 : y1;
        const hi = up ? y1 : y0;
        if (sy < lo || sy >= hi) continue;
        crossings.push({ x: x0 + ((sy - y0) * (x1 - x0)) / (y1 - y0), w: up ? 1 : -1 });
      }
      if (crossings.length < 2) continue;
      crossings.sort((a, b) => a.x - b.x);
      let winding = 0;
      for (let c = 0; c < crossings.length - 1; c++) {
        winding += crossings[c].w;
        if (winding === 0) continue;
        span(coverage, width, row, crossings[c].x, crossings[c + 1].x);
      }
    }
  }
  for (let i = rowFrom * width; i < rowTo * width; i++) {
    if (coverage[i] > 1) coverage[i] = 1;
  }
}

/**
 * Add one sub-scanline's span [from, to) to a pixel row.
 * @param {Float32Array} coverage @param {number} width @param {number} row
 * @param {number} from @param {number} to
 */
function span(coverage, width, row, from, to) {
  const a = Math.max(0, from);
  const b = Math.min(width, to);
  if (b <= a) return;
  const line = row * width;
  const first = Math.floor(a);
  const last = Math.min(width - 1, Math.floor(b));
  for (let px = first; px <= last; px++) {
    const overlap = Math.min(b, px + 1) - Math.max(a, px);
    if (overlap > 0) coverage[line + px] += overlap / SUB;
  }
}

/** The characters the font has. */
export function hasGlyph(/** @type {string} */ char) {
  return Object.hasOwn(FONT.glyphs, char);
}
