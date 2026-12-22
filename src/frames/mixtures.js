/** PIXD-175, panel DEPG1330RTE133F5HP. Lab solids and symmetric pair
 * residuals fitted from 45 mixtures (paperlesspaper-docs 1c0dc71, 2026-11-10).
 * For each pair, regress observed minus linear Lab on 4xy with ridge 0.12,
 * then multiply by four. Keep full precision for deterministic dot placement.
 * Order matches CALIBRATION.inks in spectra.js.
 */
export const inks = [
  [16.84359, 0.97777, -11.17805],
  [77.92815, 0.91891, -2.58464],
  [37.58312, 12.65536, -51.60895],
  [42.46537, -14.87102, 7.30163],
  [36.14748, 52.21898, 27.85133],
  [76.50884, -9.81753, 72.69309],
];
export const interaction = [
  [0, 0, 0],
  [4.504280623608026, 5.450766146993318, -7.557999999999996],
  [-1.4628775055679262, 8.940864142538976, -14.303082405345203],
  [7.249091314031179, 29.423741648106898, 32.49359465478842],
  [4.311870824053448, 41.29563028953228, 1.505104677060133],
  [8.24846325167037, 11.460561247216035, 18.51507349665924],
  [4.504280623608026, 5.450766146993318, -7.557999999999996],
  [0, 0, 0],
  [-0.8005657015590236, -19.646841870824055, 6.6565968819599135],
  [5.867991091314028, 1.0595723830734969, 52.58138084632516],
  [6.356592427616928, -38.16091759465479, -34.52860579064588],
  [-3.06742984409803, -8.112057906458796, 29.962628062360803],
  [-1.4628775055679262, 8.940864142538976, -14.303082405345203],
  [-0.8005657015590236, -19.646841870824055, 6.6565968819599135],
  [0, 0, 0],
  [-5.328164810690425, -35.43152783964365, 22.366841870824057],
  [3.0512828507795153, -42.93344320712695, -41.5057995545657],
  [23.393220489977722, -31.840650334075722, 35.56478396436524],
  [7.249091314031179, 29.423741648106898, 32.49359465478842],
  [5.867991091314028, 1.0595723830734969, 52.58138084632516],
  [-5.328164810690425, -35.43152783964365, 22.366841870824057],
  [0, 0, 0],
  [14.273055679287305, -0.8701737193764013, 39.3013986636971],
  [19.525224944320694, -6.727817371937642, 61.29052115812916],
  [4.311870824053448, 41.29563028953228, 1.505104677060133],
  [6.356592427616928, -38.16091759465479, -34.52860579064588],
  [3.0512828507795153, -42.93344320712695, -41.5057995545657],
  [14.273055679287305, -0.8701737193764013, 39.3013986636971],
  [0, 0, 0],
  [20.589296213808446, -42.224454342984416, 26.555804008908687],
  [8.24846325167037, 11.460561247216035, 18.51507349665924],
  [-3.06742984409803, -8.112057906458796, 29.962628062360803],
  [23.393220489977722, -31.840650334075722, 35.56478396436524],
  [19.525224944320694, -6.727817371937642, 61.29052115812916],
  [20.589296213808446, -42.224454342984416, 26.555804008908687],
  [0, 0, 0],
];
// D65, relative Y=1. The input values are already in sRGB.
/** @param {number} x */
const clamp = (x, low = 0, high = 1) => Math.max(low, Math.min(x, high));
const lin = Float64Array.from({ length: 256 }, (_, i) =>
  i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4,
);
/** @param {number} t */
const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (t * 841) / 108 + 4 / 29);
/** @param {number} t */
const inv = (t) => (t > 6 / 29 ? t ** 3 : ((t - 4 / 29) * 108) / 841);
/** @param {number} r @param {number} g @param {number} b */
function rgbLab(r, g, b) {
  r = lin[r];
  g = lin[g];
  b = lin[b];
  return xyzLab([
    0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    0.2126729 * r + 0.7151522 * g + 0.072175 * b,
    0.0193339 * r + 0.119192 * g + 0.9503041 * b,
  ]);
}
/** @param {number[]} value */
export function xyzLab([X, Y, Z]) {
  const y = f(Y);
  return [116 * y - 16, 500 * (f(X / 0.95047) - y), 200 * (y - f(Z / 1.08883))];
}
/** @param {number[]} value */
export function xyz([L, a, b]) {
  const y = (L + 16) / 116;
  return [0.95047 * inv(y + a / 500), inv(y), 1.08883 * inv(y - b / 200)];
}
// Separable running boxes, edge replication. Three boxes approximate
// a Gaussian, matching second moment with fractional end samples.
/** @param {Float32Array} src @param {number} w @param {number} sigma @param {Float32Array} [b] @param {Float32Array} [c] */
export function blur(
  src,
  w,
  sigma,
  b = new Float32Array(src.length),
  c = new Float32Array(src.length),
) {
  const passes = 3;
  const h = src.length / w;
  let a = src;
  const variance = (sigma * sigma) / passes;
  const r = Math.floor((Math.sqrt(12 * variance + 1) - 1) / 2);
  const n = 2 * r + 1,
    edge =
      ((variance - (r * (r + 1)) / 3) * n) / (2 * ((r + 1) ** 2 - variance));
  const scale = 1 / (n + 2 * edge);
  /** @param {Float32Array} input @param {Float32Array} out @param {number} width @param {number} height */
  function transpose(input, out, width, height) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let sum = input[row] * (r + 1);
      for (let x = 1; x <= r; x++) sum += input[row + Math.min(width - 1, x)];
      for (let x = 0; x < width; x++) {
        const right = input[row + Math.min(width - 1, x + r + 1)];
        out[x * height + y] =
          (sum + edge * (input[row + Math.max(0, x - r - 1)] + right)) * scale;
        sum += right - input[row + Math.max(0, x - r)];
      }
    }
  }
  for (let i = 0; i < passes; i++) {
    transpose(a, b, w, h);
    transpose(b, c, h, w);
    a = c;
  }
  return c;
}
/** @param {number} n */
export const planes = (n, k = 3) =>
  Array.from({ length: k }, () => new Float32Array(n));

/** @param {number[]} p */
function predict(p, coeff = interaction) {
  const lab = [0, 0, 0];
  for (let i = 0; i < 6; i++)
    if (p[i]) {
      for (let c = 0; c < 3; c++) lab[c] += inks[i][c] * p[i];
      for (let j = 0; j < i; j++)
        if (p[j]) {
          const v = coeff[6 * i + j],
            w = p[i] * p[j];
          for (let c = 0; c < 3; c++) lab[c] += w * v[c];
        }
    }
  return lab;
}
/** @typedef {{lab:number[],p:number[],grain:number,colour:number}} Recipe */
/** @typedef {Recipe & {axis:number,lo:Node|null,hi:Node|null,min:number[],max:number[]}} Node */
// A library of all 20,349 ways to allocate 16 dots to six inks.
// These are seeds for continuous coverage, never physical tiles.
/** @param {number} allowed */
function catalog(allowed) {
  const count = 16;
  /** @type {Recipe[]} */
  const out = [];
  /** @param {number[]} p @param {number} left */
  function enumerate(p, left) {
    if (p.length === 5) {
      if (left && !(allowed & 32)) return;
      const fractions = [...p, left].map((x) => x / count);
      const lab = predict(fractions);
      let grain = 0,
        colour = 0;
      for (let i = 0; i < 6; i++) {
        grain += fractions[i] * (inks[i][0] - lab[0]) ** 2;
        colour +=
          fractions[i] *
          ((inks[i][1] - lab[1]) ** 2 + (inks[i][2] - lab[2]) ** 2);
      }
      out.push({ lab, p: fractions, grain, colour });
    } else
      for (let i = 0; i <= (allowed & (1 << p.length) ? left : 0); i++)
        enumerate([...p, i], left - i);
  }
  enumerate([], count);
  return out;
}
/** @param {Recipe[]} rows @returns {Node|null} */
function tree(rows, depth = 0) {
  if (!rows.length) return null;
  const axis = depth % 3;
  rows.sort((a, b) => a.lab[axis] - b.lab[axis]);
  const m = rows.length >> 1,
    point = /** @type {Node} */ (rows[m]);
  point.axis = axis;
  point.lo = tree(rows.slice(0, m), depth + 1);
  point.hi = tree(rows.slice(m + 1), depth + 1);
  point.min = [...point.lab];
  point.max = [...point.lab];
  for (const child of [point.lo, point.hi])
    if (child)
      for (let k = 0; k < 3; k++) {
        point.min[k] = Math.min(child.min[k], point.min[k]);
        point.max[k] = Math.max(child.max[k], point.max[k]);
      }
  return point;
}
// One active catalogue per worker. No retained images or unbounded colour cache.
/** @type {Node|null} */
let gamut = null;
let palette = 0;
/** @param {number} L @param {number} a @param {number} b */
function nearest(L, a, b) {
  const sat = a * a + b * b;
  const neutral = 1 / (1 + sat / 85);
  let score = Infinity,
    best = /** @type {number[]} */ ([]);
  /** @param {Node|null} r */
  function visit(r) {
    if (!r) return;
    const lo = r.min,
      hi = r.max;
    const bound =
      2.6 * (L - clamp(L, lo[0], hi[0])) ** 2 +
      (a - clamp(a, lo[1], hi[1])) ** 2 +
      (b - clamp(b, lo[2], hi[2])) ** 2;
    if (bound >= score) return;
    const dl = L - r.lab[0],
      da = a - r.lab[1],
      db = b - r.lab[2];
    // Penalise hue turns more than desaturation, trading luma variance
    // against conspicuous coloured specks near the paper axis.
    const cost =
      2.6 * dl * dl +
      da * da +
      db * db +
      (0.85 * (a * db - b * da) ** 2) / (sat + 16) +
      0.009 * r.grain +
      (0.002 + 0.012 * neutral) * r.colour;
    if (cost < score) {
      score = cost;
      best = r.p;
    }
    const left = (r.axis === 0 ? dl : r.axis === 1 ? da : db) < 0;
    visit(left ? r.lo : r.hi);
    visit(left ? r.hi : r.lo);
  }
  visit(gamut);
  return best;
}
/** @type {Map<number,number[]>} */
const memo = new Map();
/** @param {number} x @param {number} y @param {number} z */
function lookup(x, y, z) {
  const key = x * 65536 + y * 256 + z;
  let v = memo.get(key);
  if (!v) {
    v = nearest(2 * x, 2 * y, 2 * z);
    if (memo.size >= 131072) memo.clear();
    memo.set(key, v);
  }
  return v;
}
/** The mixtures of the inks allowed, kept until other inks are. @param {number} allowed */
function load(allowed) {
  if (palette === allowed) return;
  memo.clear();
  gamut = tree(catalog(allowed));
  palette = allowed;
}

/** The coverage of the six inks for one colour, between the mixtures of the eight colours round it, added to `p` from
 * `at` on. @param {number} L @param {number} A @param {number} B @param {Float32Array|number[]} p @param {number} at */
function cover(L, A, B, p, at) {
  const l = L / 2,
    a = A / 2,
    b = B / 2,
    x = Math.floor(l),
    y = Math.floor(a),
    z = Math.floor(b);
  for (let corner = 0; corner < 8; corner++) {
    const dx = corner & 1,
      dy = (corner >> 1) & 1,
      dz = corner >> 2;
    const w =
      (dx ? l - x : 1 - l + x) *
      (dy ? a - y : 1 - a + y) *
      (dz ? b - z : 1 - b + z);
    const q = lookup(x + dx, y + dy, z + dz);
    for (let k = 0; k < 6; k++) p[at + k] += w * q[k];
  }
}
/** A photo that keeps less than this much of its contrast in its mixtures has lost its light and dark (PIXD-216). In
 * the middle of a gap: of the 205 photos this was found with one kept 0.16 to 0.42 of it, by method and settings, taken
 * in violet light; no other one less than 0.78. */
export const CONTRAST_LOST = 0.6;
/** Its colours give way until it keeps this much. */
export const CONTRAST_KEPT = 0.85;
/** A photo flatter than this (standard deviation of its lightness on the paper, L*) has no light and dark to lose. */
const FLAT = 3;
/** The black-to-white axis at a lightness. @param {number} L @param {number} c 1 for a*, 2 for b* */
const axis = (L, c) =>
  inks[0][c] + (inks[1][c] - inks[0][c]) * clamp((L - inks[0][0]) / (inks[1][0] - inks[0][0]));
/** Pixels looked at to see whether a photo has lost its contrast, and for each share of its colour tried then. */
const SAMPLE = 20_000,
  SAMPLE_EACH = 5_000;
/** How much of a photo's contrast its mixtures keep, from an even sample of its pixels: the slope of their lightness over
 * the photo's. 1 for a flat photo.
 * @param {Target} target @param {number} [part] how much of each colour, as its distance from the axis, is asked for
 * @param {number} [sample] how many pixels */
export function contrastKept({ lab: [L, A, B], allowed, width }, part = 1, sample = SAMPLE) {
  load(allowed);
  // One pixel from every cell of a grid, each elsewhere in its cell: from every part of the photo, whatever its size and
  // whichever row or column is unlike the others.
  const step = Math.ceil(Math.sqrt(L.length / sample)),
    height = L.length / width,
    within = (/** @type {number} */ cell) => Math.floor(((cell * 0.618) % 1) * step);
  const p = [0, 0, 0, 0, 0, 0];
  let n = 0,
    x = 0,
    y = 0,
    xx = 0,
    xy = 0;
  for (let v = 0; v * step < height; v++)
    for (let u = 0; u * step < width; u++) {
      const row = v * step + within(u),
        col = u * step + within(v);
      if (row >= height || col >= width) continue;
      const i = row * width + col,
        l = L[i],
        a0 = axis(l, 1),
        b0 = axis(l, 2);
      p.fill(0);
      cover(l, a0 + part * (A[i] - a0), b0 + part * (B[i] - b0), p, 0);
      const kept = predict(p)[0];
      n++;
      x += l;
      y += kept;
      xx += l * l;
      xy += l * kept;
    }
  const spread = xx / n - (x / n) ** 2;
  return spread < FLAT * FLAT ? 1 : (xy / n - (x / n) * (y / n)) / spread;
}
/** Take the colour of a whole photo back, evenly and only as far as its light and dark need it. A colour far beyond
 * these inks has for its nearest mixture one that gives up light and dark for it: a photo taken in the light of one
 * colour becomes a flat area. A photo that keeps more than CONTRAST_LOST stays as it is, dot for dot, and so does one that no
 * less colour would help.
 * @param {Target} target @returns {Target} */
export function withinReach(target) {
  if (target.mono || contrastKept(target) >= CONTRAST_LOST) return target;
  // From the most colour down in small steps, since less of it does not always keep more: the first that is enough.
  let part = 63 / 64;
  while (part > 0 && contrastKept(target, part, SAMPLE_EACH) < CONTRAST_KEPT) part -= 1 / 64;
  if (part <= 0) return target;
  const [L, A, B] = target.lab;
  for (let i = 0; i < L.length; i++) {
    const a0 = axis(L[i], 1),
      b0 = axis(L[i], 2);
    A[i] = a0 + part * (A[i] - a0);
    B[i] = b0 + part * (B[i] - b0);
  }
  return target;
}
/** @param {Target} target */
export function separate({ lab: [L, A, B], mono, allowed }) {
  const p = new Float32Array(6 * L.length);
  if (!mono) load(allowed);
  for (let i = 0; i < L.length; i++) {
    const j = 6 * i;
    if (mono) {
      const w = clamp((L[i] - inks[0][0]) / (inks[1][0] - inks[0][0]));
      p[j + 1] = w;
      p[j] = 1 - w;
      continue;
    }
    cover(L[i], A[i], B[i], p, j);
  }
  return p;
}

/** @typedef {{rgb: Uint8Array,width:number,height:number,saturation:number}} Raster */
/** @typedef {{lab:Float32Array[],mask:Uint8Array,mono:boolean,allowed:number,scratch:Float32Array[],width:number}} Target */
/** Scale Lab to paper contrast, gradually admitting the shadow cast.
 * @param {Raster} frame */
function reference({ width, height, rgb, saturation }) {
  const n = width * height,
    out = planes(n),
    mask = new Uint8Array(n);
  const [K, W] = inks;
  const gain = (W[0] - K[0]) / 100;
  for (let i = 0; i < n; i++) {
    const [l, a, b] = rgbLab(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]);
    const toe = (1 - l / 100) ** 3;
    out[0][i] = K[0] + gain * l;
    out[1][i] = W[1] + gain * a * saturation;
    out[2][i] = W[2] + gain * b * saturation + toe * (K[2] - W[2]);
    // Proxies, not semantic segmentation.
    mask[i] =
      a * a + b * b < 36
        ? 1
        : l > 12 &&
            l < 97 &&
            a > 3 &&
            b > 2 &&
            b > 0.33 * a &&
            b < 3.6 * a &&
            a < 37 &&
            b < 48
          ? 2
          : b < -8 && a < 14 && l > 38
            ? 3
            : a < -6 && b > 4
              ? 4
              : 0;
  }
  return { lab: out, mask, width, height };
}
/** @param {Raster} frame @param {string} mode @param {number} allowed @returns {Target} */
export function tone(frame, mode, allowed) {
  const {
    lab: [L, A, B],
    mask,
    width,
  } = reference(frame);
  const scratch = planes(L.length);
  const fine = blur(L, width, 2.1, scratch[0], scratch[1]),
    wide = blur(L, width, 15, scratch[0], scratch[2]);
  const [K, W] = inks,
    span = W[0] - K[0];
  let neutral = 0;
  for (const s of mask) if (s === 1) neutral++;
  const mono =
    allowed === 3 || frame.saturation === 0 || neutral / L.length > 0.997;
  const vivid = mode === "print";
  for (let i = 0; i < L.length; i++) {
    const t = clamp((L[i] - K[0]) / span),
      skin = mask[i] === 2;
    const base = 4 * t * (1 - t);
    // Bounded detail boost at two angular scales. Limit halos at hard steps.
    const delta = clamp(L[i] - fine[i], -6, 6),
      local = clamp(fine[i] - wide[i], -9, 9);
    L[i] = clamp(
      L[i] +
        base * ((vivid ? 5 : 2.6) * (t - 0.5) + (skin ? 1.35 : 0.45)) +
        (vivid ? 0.56 : 0.35) * delta +
        (vivid ? 0.24 : 0.13) * local,
      K[0],
      W[0],
    );
    const chroma = skin ? 1.07 : mask[i] === 3 || mask[i] === 4 ? 1.16 : 1;
    const gain = chroma * (vivid ? 1.23 : 1);
    A[i] = W[1] + (A[i] - W[1]) * gain;
    const bias = W[2] + (K[2] - W[2]) * (1 - t) ** 3;
    B[i] = bias + (B[i] - bias) * gain;
  }
  return { lab: [L, A, B], mask, mono, allowed: mono ? 3 : allowed, scratch, width };
}
