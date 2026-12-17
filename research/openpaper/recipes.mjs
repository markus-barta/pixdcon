import { predict, inks } from "./model.mjs";
import { clamp } from "./color.mjs";

// A library of all 20,349 ways to allocate 16 dots to six inks.
// These are seeds for continuous coverage, never physical tiles.
export function catalog(count = 16) {
  const out = [];
  function enumerate(p, left) {
    if (p.length === 5) {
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
    } else for (let i = 0; i <= left; i++) enumerate([...p, i], left - i);
  }
  enumerate([], count);
  return out;
}
function tree(rows, depth = 0) {
  if (!rows.length) return null;
  const axis = depth % 3;
  rows.sort((a, b) => a.lab[axis] - b.lab[axis]);
  const m = rows.length >> 1,
    point = rows[m];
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
let gamut;
function nearest(L, a, b) {
  const sat = a * a + b * b;
  const neutral = 1 / (1 + sat / 85);
  let score = Infinity,
    best;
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
const memo = new Map();
function lookup(x, y, z) {
  const key = x * 65536 + y * 256 + z;
  let v = memo.get(key);
  if (!v) {
    v = nearest(2 * x, 2 * y, 2 * z);
    memo.set(key, v);
  }
  return v;
}
export function separate({ lab: [L, A, B], mono }) {
  const p = new Float32Array(6 * L.length);
  if (!mono) gamut ??= tree(catalog());
  for (let i = 0; i < L.length; i++) {
    const j = 6 * i;
    if (mono) {
      const w = clamp((L[i] - inks[0][0]) / (inks[1][0] - inks[0][0]));
      p[j + 1] = w;
      p[j] = 1 - w;
      continue;
    }
    const l = L[i] / 2,
      a = A[i] / 2,
      b = B[i] / 2,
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
      for (let k = 0; k < 6; k++) p[j + k] += w * q[k];
    }
  }
  return p;
}
