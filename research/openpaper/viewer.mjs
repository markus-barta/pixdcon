import { de, rgb, xyz, xyzLab } from "./color.mjs";
import { inks } from "./model.mjs";
import { correction } from "./placement.mjs";
import { blur } from "./filters.mjs";

export function reflectance(dots, w, sigma = 1.35) {
  const out = correction(dots, w, sigma);
  for (let i = 0; i < dots.length; i++) {
    const ink = inks[dots[i]];
    out[0][i] += ink[0];
    out[1][i] += ink[1];
    out[2][i] += ink[2];
  }
  return out;
}

// S-CIELAB-inspired, in Lab rather than linear opponent coordinates.
// Unit DC response and mild luminance band-pass enhancement. Gaussian
// envelope sigmas are in degrees. Neither the optics nor the observer
// are fitted to panel photographs.
export function view(lab, w, distance) {
  const ppd = (2 * distance * Math.tan(Math.PI / 360) * 150) / 0.0254;
  const out = lab.map((v, c) => blur(v, w, ppd * [0.015, 0.032, 0.045][c]));
  const surround = blur(lab[0], w, ppd * 0.055);
  for (let i = 0; i < surround.length; i++)
    out[0][i] += 0.15 * (out[0][i] - surround[i]);
  return out;
}
export function views(lab, w) {
  return [0.4, 1, 3].map((d) => view(lab, w, d));
}
export function raster(v, w, step) {
  const h = v[0].length / w,
    tw = Math.floor(w / step),
    th = Math.floor(h / step);
  const data = Buffer.alloc(3 * tw * th);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) {
      const i = Math.floor((y + 0.5) * step) * w + Math.floor((x + 0.5) * step);
      data.set(rgb([v[0][i], v[1][i], v[2][i]]), 3 * (y * tw + x));
    }
  return { data, raw: { width: tw, height: th, channels: 3 } };
}
const XYZ = inks.map(xyz);
// Deliberately different panel hypothesis. Compare block averages in
// linear XYZ with no interactions. Also test pure cube-root mixing.
export function sensitivity(ref, dots, w) {
  const h = dots.length / w;
  let area = 0,
    cube = 0,
    count = 0;
  for (let y = 0; y + 12 <= h; y += 12)
    for (let x = 0; x + 12 <= w; x += 12) {
      const l = [0, 0, 0],
        xbar = [0, 0, 0],
        aim = [0, 0, 0];
      for (let b = 0; b < 12; b++)
        for (let a = 0; a < 12; a++) {
          const i = (y + b) * w + (x + a),
            k = dots[i];
          for (let c = 0; c < 3; c++) {
            l[c] += inks[k][c] / 144;
            xbar[c] += XYZ[k][c] / 144;
            aim[c] += ref[c][i] / 144;
          }
        }
      area += de(aim, xyzLab(xbar));
      cube += de(aim, l);
      count++;
    }
  return { area: area / count, cube: cube / count };
}
const mean = (sum, n) => (n ? sum / n : null);
const rms = (ss, n) => (n ? Math.sqrt(ss / n) : null);
export function metrics({ width: w, height: h, mask }, truth, seen) {
  const delta = [],
    sums = Array(5).fill(0),
    counts = Array(5).fill(0);
  for (let d = 0; d < 3; d++) {
    const r = truth[d],
      v = seen[d];
    let n = 0,
      error = 0;
    // Stride five with changing phase to avoid locking to dot screens.
    for (let y = 5; y < h - 5; y += 3)
      for (let x = 5 + (y % 5); x < w - 5; x += 5) {
        const i = y * w + x,
          e = de([r[0][i], r[1][i], r[2][i]], [v[0][i], v[1][i], v[2][i]]);
        n++;
        error += e;
        if (d === 1) {
          sums[mask[i]] += e;
          counts[mask[i]]++;
        }
      }
    delta.push(error / n);
  }
  const [near, mid, far] = seen,
    [tn, tm, tf] = truth;
  const residual = far[0].map((v, i) => v - tf[0][i]);
  const base = blur(residual, w, 12);
  let detail = 0,
    texture = 0,
    xx = 0,
    yy = 0,
    xy = 0,
    shrink = 0,
    edges = 0,
    total = 0;
  let noise = 0,
    flat = 0,
    chroma = 0,
    neutral = 0,
    band = 0,
    worm = 0;
  // Local line coherence of the high-frequency residual. Count energy
  // surviving the strongest of four 7-pixel oriented averaging filters.
  const g = near[0].map((v, i) => v - tn[0][i] - (mid[0][i] - tm[0][i]));
  const dirs = [1, w, w - 1, w + 1];
  for (let y = 8; y < h - 8; y += 2)
    for (let x = 8 + ((y / 2) % 2); x < w - 8; x += 2) {
      const i = y * w + x;
      const a = tm[0][i] - tf[0][i],
        b = mid[0][i] - far[0][i];
      const tx = tm[0][i + 2] - tm[0][i - 2],
        ty = tm[0][i + 2 * w] - tm[0][i - 2 * w];
      const vx = mid[0][i + 2] - mid[0][i - 2],
        vy = mid[0][i + 2 * w] - mid[0][i - 2 * w];
      const strength = tx * tx + ty * ty;
      total++;
      detail += (a - b) ** 2;
      if (strength > 64) {
        shrink += Math.max(0, 1 - (tx * vx + ty * vy) / strength);
        edges++;
      } else if (Math.abs(a) > 0.4) {
        xx += a * a;
        xy += a * b;
        yy += b * b;
        texture++;
      }
      if (mask[i] === 1) {
        for (let c = 1; c < 3; c++)
          chroma += (near[c][i] - tn[c][i] - (far[c][i] - tf[c][i])) ** 2;
        neutral++;
      }
      if (
        strength < 2 &&
        Math.abs(a) < 0.6 &&
        Math.abs(tn[0][i] - tf[0][i]) < 1.1
      ) {
        flat++;
        noise += g[i] * g[i];
        band += (residual[i] - base[i]) ** 2;
        let longest = 0;
        for (const d of dirs) {
          let s = g[i];
          for (let l = 1; l <= 3; l++) s += g[i - l * d] + g[i + l * d];
          longest = Math.max(longest, Math.abs(s / 7));
        }
        worm += longest * longest;
      }
    }
  const region = (i) => (counts[i] >= 50 ? mean(sums[i], counts[i]) : null);
  return {
    near: delta[0],
    wall: delta[1],
    far: delta[2],
    skin: region(2),
    sky: region(3),
    leaf: region(4),
    detail: rms(detail, total),
    texture: texture && xx * yy > 0 ? xy / Math.sqrt(xx * yy) : null,
    grain: rms(noise, flat),
    neutral: rms(chroma, neutral),
    bands: rms(band, flat),
    smear: mean(shrink, edges),
    worms: rms(worm, flat),
  };
}
