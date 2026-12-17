import sharp from "sharp";
import { rgbLab, clamp } from "./color.mjs";
import { inks } from "./model.mjs";
import { blur, planes } from "./filters.mjs";
import { W, H } from "./bmp.mjs";
sharp.concurrency(1);
sharp.cache(false);

export async function photo(input, width = W, height = H, focus = [0.5, 0.5]) {
  const pipeline = sharp(input)
    .autoOrient()
    .flatten({ background: "white" })
    .toColourspace("srgb");
  const meta = await pipeline.metadata();
  const { width: w, height: h } = meta.autoOrient;
  const scale = Math.min(w / width, h / height);
  const cw = Math.round(scale * width),
    ch = Math.round(scale * height);
  const rgb = await pipeline
    .extract({
      left: Math.round(clamp(w * focus[0] - cw / 2, 0, w - cw)),
      top: Math.round(clamp(h * focus[1] - ch / 2, 0, h - ch)),
      width: cw,
      height: ch,
    })
    .resize(width, height, {
      fit: "fill",
      kernel: "lanczos3",
      fastShrinkOnLoad: false,
    })
    .removeAlpha()
    .raw()
    .toBuffer();
  return { rgb, width, height };
}
// Common scoring reference: scale the full Lab image uniformly to paper
// contrast. Partial adaptation to the black cast in deep shadows.
// No local contrast boost, clipping to ink gamut or fitted interactions.
export function reference({ width, height, rgb }) {
  const n = width * height,
    out = planes(n),
    mask = new Uint8Array(n);
  const [K, W] = inks;
  const gain = (W[0] - K[0]) / 100;
  for (let i = 0; i < n; i++) {
    const [l, a, b] = rgbLab(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]);
    const toe = (1 - l / 100) ** 3;
    out[0][i] = K[0] + gain * l;
    out[1][i] = W[1] + gain * a;
    out[2][i] = W[2] + gain * b + toe * (K[2] - W[2]);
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
export function tone(frame, mode) {
  const {
    lab: [L, A, B],
    mask,
    width,
  } = reference(frame);
  const fine = blur(L, width, 2.1),
    wide = blur(L, width, 15);
  const [K, W] = inks,
    span = W[0] - K[0];
  let neutral = 0;
  for (const s of mask) if (s === 1) neutral++;
  const mono = neutral / L.length > 0.997;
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
  return { lab: [L, A, B], mask, mono };
}
