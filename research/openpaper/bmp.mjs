import { codes, colors } from "./model.mjs";
export const W = 1200,
  H = 1600;
// Same wire format as src/frames/spectra.js. Use the November palette for
// viewers of the BMP file. Stock hardware consumes the indices directly.
export function encode(pixels) {
  if (pixels.length !== W * H) throw new RangeError("wrong panel size");
  const out = Buffer.alloc(118 + pixels.length / 2);
  out.write("BM");
  for (const [offset, value] of [
    [2, out.length],
    [10, 118],
    [14, 40],
    [18, W],
    [22, -H],
    [34, pixels.length / 2],
    [46, 16],
  ]) {
    out.writeInt32LE(value, offset);
  }
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(4, 28);
  codes.forEach((code, i) => out.set(colors[i].toReversed(), 54 + 4 * code));
  for (let i = 0; i < pixels.length; i += 2) {
    const l = codes[pixels[i]],
      r = codes[pixels[i + 1]];
    if (l === undefined || r === undefined) throw new RangeError("unknown ink");
    out[118 + i / 2] = (l << 4) | r;
  }
  return out;
}
export function preview(pixels) {
  const out = Buffer.alloc(3 * pixels.length);
  for (let i = 0; i < pixels.length; i++) out.set(colors[pixels[i]], 3 * i);
  return out;
}
