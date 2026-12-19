/** Deterministic void-and-cluster rank screen. Periodic Gaussian density,
 * first relax a sparse seed, then remove clusters for dark ranks and add
 * dots to the emptiest voids for light ranks. Built once on demand.
 */
function blueScreen() {
  const size = 64,
    n = size * size;
  const density = new Float64Array(n),
    dots = new Uint8Array(n),
    ranks = new Uint16Array(n);
  /** @param {number} i @param {number} delta */
  function change(i, delta) {
    dots[i] += delta;
    for (let y = -5; y <= 5; y++)
      for (let x = -5; x <= 5; x++) {
        const j = (((i >> 6) + y) & 63) * 64 + ((i + x) & 63);
        density[j] += delta * Math.exp(-(x * x + y * y) / 4.5);
      }
  }
  /** @param {number} filled */
  function pick(filled) {
    let best = -Infinity,
      at = 0;
    for (let i = 0; i < n; i++)
      if (dots[i] === filled) {
        const score = filled ? density[i] : -density[i];
        if (score > best) {
          best = score;
          at = i;
        }
      }
    return at;
  }
  let seed = 127;
  const start = n / 8;
  for (let i = 0; i < start;) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed >>> 20;
    if (!dots[j]) {
      change(j, 1);
      i++;
    }
  }
  for (let i = 0; i < n; i++) {
    const from = pick(1);
    change(from, -1);
    const to = pick(0);
    change(to, 1);
    if (from === to) break;
  }
  const initial = dots.slice();
  for (let i = start - 1; i >= 0; i--) {
    const j = pick(1);
    ranks[j] = i;
    change(j, -1);
  }
  for (let i = 0; i < n; i++) if (initial[i]) change(i, 1);
  for (let i = start; i < n; i++) {
    const j = pick(0);
    ranks[j] = i;
    change(j, 1);
  }
  return ranks;
}
/** @type {Uint16Array|undefined} */
let blue;
/** @param {number} x @param {number} y @param {boolean} grain */
export function threshold(x, y, grain) {
  if (grain)
    return ((blue ??= blueScreen())[(y & 63) * 64 + (x & 63)] + 0.5) / 4096;
  let rank = 0;
  for (let i = 0; i < 3; i++)
    rank = (rank << 2) | ((((x ^ y) >> i) & 1) << 1) | ((y >> i) & 1);
  return (rank + 0.5) / 64;
}
