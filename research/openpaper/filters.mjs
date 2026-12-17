// Separable running boxes, edge replication. Three boxes approximate
// a Gaussian, matching second moment with fractional end samples.
export function blur(src, w, sigma, passes = 3) {
  const h = src.length / w;
  let a = src,
    b = new Float32Array(src.length),
    c = new Float32Array(src.length);
  const variance = (sigma * sigma) / passes;
  const r = Math.floor((Math.sqrt(12 * variance + 1) - 1) / 2);
  const n = 2 * r + 1,
    edge =
      ((variance - (r * (r + 1)) / 3) * n) / (2 * ((r + 1) ** 2 - variance));
  const scale = 1 / (n + 2 * edge);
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
export const planes = (n, k = 3) =>
  Array.from({ length: k }, () => new Float32Array(n));
