/** PIXD-175 multiscale ink placement. Indices here are contiguous
 * calibration slots. Translate to panel codes only after the final pass. */
import { inks, interaction, planes, blur, xyz, xyzLab } from "./mixtures.js";
/** @typedef {import("./mixtures.js").Target} Target */
/** @typedef {ReturnType<typeof kernel>} Kernel */
// Diffuse six coverage debts instead of three colour residuals. Colour alone
// cannot distinguish, for example, a quiet grey from a high-variance metamer.
/** @param {Float32Array} p @param {number} w @param {number} allowed @param {boolean} serpentine */
export function diffuse(p, w, allowed, serpentine) {
  const n = p.length / 6,
    out = new Uint8Array(n);
  let row = new Float32Array(6 * (w + 2)),
    next = row.slice();
  for (let y = 0; y < n / w; y++) {
    const step = serpentine && y % 2 ? -1 : 1;
    for (let k = 0; k < w; k++) {
      const x = step === 1 ? k : w - k - 1,
        i = y * w + x,
        j = (x + 1) * 6;
      let best = -Infinity,
        ink = 0;
      for (let c = 0; c < 6; c++) {
        const d = row[j + c] + p[6 * i + c];
        if (allowed & (1 << c) && d > best) {
          best = d;
          ink = c;
        }
      }
      out[i] = ink;
      for (let c = 0; c < 6; c++) {
        const e = (row[j + c] + p[6 * i + c] - Number(c === ink)) / 16;
        row[j + c + 6 * step] += 7 * e;
        next[j + c - 6 * step] += 3 * e;
        next[j + c] += 5 * e;
        next[j + c + 6 * step] += e;
      }
    }
    const tmp = row;
    row = next;
    next = tmp;
    next.fill(0);
  }
  return out;
}

// Local crowding. Convolve six indicator planes before evaluating pair
// terms. The spread radius is an assumption and can be varied independently.
/** @typedef {{f: Float32Array[],temp:Float32Array,out:Float32Array[]}} Scratch */
/** @param {Uint8Array} dots @param {number} w @param {Scratch} scratch */
function correction(dots, w, scratch, hedge = false) {
  const { f, temp, out } = scratch;
  for (const channel of out) channel.fill(0);
  for (let k = 0; k < 6; k++) {
    // The first transpose reads the entire input before writing back.
    for (let i = 0; i < dots.length; i++) f[k][i] = Number(dots[i] === k);
    blur(f[k], w, 1.35, temp, f[k]);
  }

  for (let a = 1; a < 6; a++)
    for (let b = 0; b < a; b++) {
      const u = f[a],
        v = f[b],
        [x, y, z] = interaction[6 * a + b];
      for (let i = 0; i < dots.length; i++) {
        const k = u[i] * v[i];
        out[0][i] += x * k;
        out[1][i] += y * k;
        out[2][i] += z * k;
      }
    }
  if (hedge) {
    // Minimise the expected squared bias under three alternative panel
    // models. The balance of 60% fitted, 25% cube and 15% area is a prior.
    const solids = inks.map(xyz);
    for (let i = 0; i < dots.length; i++) {
      const linear = [0, 0, 0],
        cube = [0, 0, 0];
      for (let k = 0; k < 6; k++)
        for (let c = 0; c < 3; c++) {
          linear[c] += f[k][i] * solids[k][c];
          cube[c] += f[k][i] * inks[k][c];
        }
      const area = xyzLab(linear);
      for (let c = 0; c < 3; c++)
        out[c][i] = 0.6 * out[c][i] + 0.15 * (area[c] - cube[c]);
    }
  }
  return out;
}

// Correlation of the visual filter with itself. Squared error is then
// e'Ke. For an edit d its exact change is 2 d'Ke + d'Kd, so only a local
// stencil of Ke needs updating. Zero residual outside the image.
/** @param {number} w */
function kernel(w) {
  const taps = [
    [1, 4, 6, 4, 1],
    [1, 8, 28, 56, 70, 56, 28, 8, 1],
    [1, 12, 66, 220, 495, 792, 924, 792, 495, 220, 66, 12, 1],
  ];
  const r = 6,
    side = 2 * r + 1;
  const offsets = [],
    luma = [],
    colour = [];
  for (let y = -r; y <= r; y++)
    for (let x = -r; x <= r; x++) {
      const [near, mid, far] = taps.map((t) => {
        const half = t.length >> 1;
        return ((t[half + x] || 0) * (t[half + y] || 0)) / 2 ** (4 * half);
      });
      offsets.push(y * w + x);
      luma.push(0.22 * near + 0.48 * mid + 0.3 * far);
      colour.push(0.63 * far);
    }
  return { r, side, offsets, luma, colour };
}
/** @param {Uint8Array} dots @param {Target} target @param {boolean} balance @param {number} w @param {Scratch} scratch */
function residual(dots, target, balance, w, scratch) {
  const out = correction(dots, w, scratch, balance);
  for (let i = 0; i < dots.length; i++)
    for (let c = 0; c < 3; c++)
      out[c][i] += inks[dots[i]][c] - target.lab[c][i];
  return out;
}
/** @param {Float32Array[]} e @param {number} w @param {Kernel} k @param {Float32Array[]} out */
function gradient(e, w, k, out) {
  const { r, side, luma, colour } = k;
  const n = e[0].length,
    h = n / w;
  // Keep the initialization identical to the incremental stencil.
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let L = 0,
        A = 0,
        B = 0;
      for (let dy = Math.max(-y, -r); dy <= Math.min(h - 1 - y, r); dy++) {
        for (let dx = Math.max(-x, -r); dx <= Math.min(w - 1 - x, r); dx++) {
          const q = (dy + r) * side + dx + r,
            j = (y + dy) * w + x + dx;
          L += luma[q] * e[0][j];
          A += colour[q] * e[1][j];
          B += colour[q] * e[2][j];
        }
      }
      const i = y * w + x;
      out[0][i] = L;
      out[1][i] = A;
      out[2][i] = B;
    }
}
// Test all 36 joint substitutions on disjoint pairs, including changes
// that would both lose individually. Penalise luminance outliers in soft
// regions, but give up this restraint around local contrast boundaries.
/** @param {Uint8Array} dots @param {number} w @param {Target} target @param {number} pass
 * @param {Float32Array[]} gradient @param {Kernel} k @param {(i:number,dl:number,da:number,db:number)=>void} edit */
function pairPass(dots, w, target, pass, gradient, k, edit) {
  const [L, A, B] = gradient,
    [l, a, b] = target.lab;
  const { luma, colour, side } = k,
    center = luma.length >> 1;
  const h = dots.length / w,
    vertical = pass % 2;
  const d = vertical ? w : 1,
    z = center + (vertical ? side : 1);
  const choices = inks
    .map((_, i) => i)
    .filter((i) => target.allowed & (1 << i));
  const costs = new Float64Array(12);
  let changes = 0;
  for (let row = 0; row < (vertical ? w : h); row++) {
    for (
      let col = (row + (pass >> 1)) % 2;
      col + 1 < (vertical ? h : w);
      col += 2
    ) {
      const i = vertical ? col * w + row : row * w + col,
        j = i + d;
      const v = inks[dots[i]],
        u = inks[dots[j]];
      const quiet = 1 / (1 + ((l[i] - l[j]) / 4) ** 2);
      for (let q = 0; q < 2; q++) {
        const index = q ? j : i,
          old = q ? u : v;
        const weight = quiet * (target.mask[index] === 2 ? 0.046 : 0.032);
        const saturation = target.mask[index] === 1 ? 0.009 : 0.0018;
        for (const t of choices) {
          const ink = inks[t],
            x = ink[0] - old[0],
            y = ink[1] - old[1],
            z = ink[2] - old[2];
          costs[6 * q + t] =
            2 * (x * L[index] + y * A[index] + z * B[index]) +
            luma[center] * x * x +
            colour[center] * (y * y + z * z) +
            weight * x * (ink[0] + old[0] - 2 * l[index]) +
            saturation *
              (y * (ink[1] + old[1] - 2 * a[index]) +
                z * (ink[2] + old[2] - 2 * b[index]));
        }
      }
      let best = -0.0001,
        first = dots[i],
        second = dots[j];
      for (const t of choices) {
        const x = 2 * luma[z] * (inks[t][0] - v[0]),
          y = 2 * colour[z] * (inks[t][1] - v[1]),
          s = 2 * colour[z] * (inks[t][2] - v[2]);
        for (const r of choices) {
          const score =
            costs[t] +
            costs[6 + r] +
            x * (inks[r][0] - u[0]) +
            y * (inks[r][1] - u[1]) +
            s * (inks[r][2] - u[2]);
          if (score < best) {
            best = score;
            first = t;
            second = r;
          }
        }
      }
      if (best === -0.0001) continue;
      for (const index of [i, j]) {
        const next = index === i ? first : second;
        if (next === dots[index]) continue;
        const old = inks[dots[index]],
          ink = inks[next];
        edit(index, ink[0] - old[0], ink[1] - old[1], ink[2] - old[2]);
        dots[index] = next;
        changes++;
      }
    }
  }
  return changes;
}
/** @param {Uint8Array} dots @param {Float32Array} p @param {Target} target @param {number} w
 * @param {string} kind @param {(fraction:number)=>void} progress */
export function search(dots, p, target, w, kind, progress) {
  const n = dots.length,
    h = n / w;
  const k = kernel(w);
  const { r, offsets, luma, colour, side } = k,
    center = offsets.length >> 1;
  const moves = [];
  for (let y = -2; y <= 2; y++)
    for (let x = -2; x <= 2; x++) {
      if (x * x + y * y > 0 && x * x + y * y <= 5)
        moves.push([x, y, center + y * side + x]);
    }
  const balance = kind === "balance";
  const passes = balance ? 8 : 6;
  // Balance consumes fractions only during diffusion. Reuse that storage
  // for coverage. Feedback and Print still need p for single-dot penalties.
  // All three need target.lab through the last residual calculation.
  const scratch = {
    f: balance
      ? Array.from({ length: 6 }, (_, i) => p.subarray(i * n, (i + 1) * n))
      : planes(n, 6),
    temp: new Float32Array(n),
    out: target.scratch,
  };
  // Coverage is dead as soon as correction has produced the residual.
  const [L, A, B] = scratch.f;
  /** @param {number} i @param {number} dl @param {number} da @param {number} db */
  function edit(i, dl, da, db) {
    const x = i % w,
      y = Math.floor(i / w);
    if (x >= r && x < w - r && y >= r && y < h - r) {
      for (let z = 0; z < offsets.length; z++) {
        const j = i + offsets[z];
        L[j] += dl * luma[z];
        A[j] += da * colour[z];
        B[j] += db * colour[z];
      }
    } else {
      for (let dy = Math.max(-y, -r); dy <= Math.min(h - 1 - y, r); dy++)
        for (let dx = Math.max(-x, -r); dx <= Math.min(w - 1 - x, r); dx++) {
          const z = center + dy * side + dx,
            j = i + offsets[z];
          L[j] += dl * luma[z];
          A[j] += da * colour[z];
          B[j] += db * colour[z];
        }
    }
  }
  for (let pass = 0; pass < passes; pass++) {
    progress(0.18 + (0.8 * pass) / passes);
    if (pass % 2 === 0) {
      gradient(residual(dots, target, balance, w, scratch), w, k, [L, A, B]);
    }
    if (balance && pass % 2 === 0) {
      pairPass(dots, w, target, pass / 2, [L, A, B], k, edit);
      continue;
    }
    let changes = 0;
    // Cycle the visit order, independent of diffusion scan lines.
    for (let row = 0; row < h; row++)
      for (let col = 0; col < w; col++) {
        const y = pass & 1 ? h - 1 - row : row,
          x = (pass + row) & 1 ? w - 1 - col : col,
          i = y * w + x;
        const old = dots[i],
          v = inks[old];
        let next = old,
          other = -1,
          best = -0.0001;
        if (!balance) {
          const penalty =
            target.mask[i] === 1 ? 10 : target.mask[i] === 2 ? 5 : 2;
          for (let t = 0; t < (target.mono ? 2 : 6); t++)
            if (t !== old && target.allowed & (1 << t)) {
              const u = inks[t],
                dl = u[0] - v[0],
                da = u[1] - v[1],
                db = u[2] - v[2];
              const delta =
                2 * (dl * L[i] + da * A[i] + db * B[i]) +
                luma[center] * dl * dl +
                colour[center] * (da * da + db * db) +
                penalty *
                  (Math.min(1, 8 * p[6 * i + old]) -
                    Math.min(1, 8 * p[6 * i + t]));
              if (delta < best) {
                best = delta;
                next = t;
              }
            }
        }
        for (let m = 0; m < moves.length; m++) {
          const move = moves[m],
            dx = move[0],
            dy = move[1],
            z = move[2];
          if (x + dx < 0 || x + dx >= w || y + dy < 0 || y + dy >= h) continue;
          const j = i + dx + dy * w,
            t = dots[j];
          if (t === old) continue;
          const u = inks[t],
            dl = u[0] - v[0],
            da = u[1] - v[1],
            db = u[2] - v[2];
          const delta =
            2 *
            (dl * (L[i] - L[j]) +
              da * (A[i] - A[j]) +
              db * (B[i] - B[j]) +
              (luma[center] - luma[z]) * dl * dl +
              (colour[center] - colour[z]) * (da * da + db * db));
          if (delta < best) {
            best = delta;
            next = t;
            other = j;
          }
        }
        if (next === old) continue;
        changes++;
        const u = inks[next],
          dl = u[0] - v[0],
          da = u[1] - v[1],
          db = u[2] - v[2];
        dots[i] = next;
        edit(i, dl, da, db);
        if (other >= 0) {
          dots[other] = old;
          edit(other, -dl, -da, -db);
        }
      }
    if (!balance && changes < n * 0.001) break;
  }
  return dots;
}
