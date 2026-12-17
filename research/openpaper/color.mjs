// D65, relative Y=1. The input values are already in sRGB.
export const clamp = (x, low = 0, high = 1) => Math.max(low, Math.min(x, high));
const lin = Float64Array.from({ length: 256 }, (_, i) =>
  i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4,
);
const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (t * 841) / 108 + 4 / 29);
const inv = (t) => (t > 6 / 29 ? t ** 3 : ((t - 4 / 29) * 108) / 841);
export function rgbLab(r, g, b) {
  r = lin[r];
  g = lin[g];
  b = lin[b];
  return xyzLab([
    0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    0.2126729 * r + 0.7151522 * g + 0.072175 * b,
    0.0193339 * r + 0.119192 * g + 0.9503041 * b,
  ]);
}
export function xyzLab([X, Y, Z]) {
  const y = f(Y);
  return [116 * y - 16, 500 * (f(X / 0.95047) - y), 200 * (y - f(Z / 1.08883))];
}
export function xyz([L, a, b]) {
  const y = (L + 16) / 116;
  return [0.95047 * inv(y + a / 500), inv(y), 1.08883 * inv(y - b / 200)];
}
function byte(t) {
  return Math.round(
    255 * clamp(t <= 0.0031308 ? 12.92 * t : 1.055 * t ** (1 / 2.4) - 0.055),
  );
}
export function rgb(lab) {
  const [x, y, z] = xyz(lab);
  return [
    byte(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    byte(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    byte(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

// CIEDE2000, unit parametric factors. Hue angles in degrees.
const rad = Math.PI / 180;
const cos = (x) => Math.cos(x * rad);
const power = (c) => Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7));
export function de([L, a, b], [M, u, v]) {
  const g = 1.5 - 0.5 * power((Math.hypot(a, b) + Math.hypot(u, v)) / 2);
  a *= g;
  u *= g;
  const C = Math.hypot(a, b),
    D = Math.hypot(u, v),
    mean = (C + D) / 2;
  const h = (360 + Math.atan2(b, a) / rad) % 360,
    j = (360 + Math.atan2(v, u) / rad) % 360;
  const diff = j - h;
  const dh =
    C * D === 0 ? 0 : diff > 180 ? diff - 360 : diff < -180 ? diff + 360 : diff;
  const H =
    C * D === 0
      ? h + j
      : (h + j + (Math.abs(diff) <= 180 ? 0 : h + j < 360 ? 360 : -360)) / 2;
  const T =
    1 -
    0.17 * cos(H - 30) +
    0.24 * cos(2 * H) +
    0.32 * cos(3 * H + 6) -
    0.2 * cos(4 * H - 63);
  const l2 = ((L + M) / 2 - 50) ** 2;
  const dl = (M - L) / (1 + (0.015 * l2) / Math.sqrt(20 + l2));
  const dc = (D - C) / (1 + 0.045 * mean);
  const dH =
    (2 * Math.sqrt(C * D) * Math.sin((dh * rad) / 2)) / (1 + 0.015 * mean * T);
  const R =
    -2 * power(mean) * Math.sin(60 * rad * Math.exp(-(((H - 275) / 25) ** 2)));
  return Math.sqrt(dl * dl + dc * dc + dH * dH + R * dc * dH);
}
