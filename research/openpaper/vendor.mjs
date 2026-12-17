// Run the supplied Apache-2.0 epdoptimize checkout directly. Resolve its
// bundler imports for Node without writing to the checkout or installing packages.
import { registerHooks } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { clamp } from "./color.mjs";
import sharp from "sharp";

export const root =
  process.env.EPDOPTIMIZE ||
  join(homedir(), ".local/share/ops-qa/pixd175/ref/epdoptimize");
export const vendorMethods = {
  jjn: "jarvisJudiceNinke",
  sierra2: "sierra2",
  fs: "floydSteinberg",
  atkinson: "atkinson",
  sierra: "sierra3",
  auto: null,
  blue: "blueNoise",
};
let api;
async function load() {
  const src = pathToFileURL(join(root, "src") + "/").href;
  const hooks = registerHooks({
    resolve(s, ctx, next) {
      if (ctx.parentURL?.startsWith(src)) {
        if (s === "rgbquant")
          return {
            shortCircuit: true,
            url: 'data:text/javascript,export default class Unused { constructor(){throw Error("Unavailable RgbQuant path")} }',
          };
        if (
          s.startsWith(".") &&
          !s.includes("?") &&
          existsSync(new URL(s + ".ts", ctx.parentURL))
        )
          s += ".ts";
      }
      return next(s, ctx);
    },
    load(url, ctx, next) {
      if (url.startsWith(src)) {
        if (url.endsWith(".json"))
          return {
            format: "module",
            shortCircuit: true,
            source: "export default " + readFileSync(new URL(url), "utf8"),
          };
        if (url.endsWith(".png?no-inline"))
          return {
            format: "module",
            shortCircuit: true,
            source: "export default " + JSON.stringify(url.split("?")[0]),
          };
      }
      return next(url, ctx);
    },
  });
  try {
    const { ditherImage } = await import(src + "dither/dither.ts");
    const { suggestProcessingOptions } = await import(
      src + "auto-processing.ts"
    );
    return { ditherImage, suggestProcessingOptions };
  } finally {
    hooks.deregister();
  }
}

// Numerical settings inferred from the calibrated offline UI 9bc585d,
// profiles/new.json diagonal correction and default per-image adjustment.
// Its target chart lacks ink IDs, so the white/saturation fallbacks apply.
const hex = ["211c2c", "dddbd2", "3d69ad", "506151", "892317", "e8c144"];
const palette = hex.map((s) => "#" + s);
const index = new Map(hex.map((s, i) => [parseInt(s, 16), i]));
async function ui({ rgb, width, height }) {
  const small = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .resize(Math.floor(width / 2), Math.floor(height / 2), { kernel: "linear" })
    .raw()
    .toBuffer();
  const y = [];
  let sat = 0,
    sum = 0;
  for (let i = 0; i < small.length; i += 48) {
    const r = small[i],
      g = small[i + 1],
      b = small[i + 2],
      hi = Math.max(r, g, b);
    sat += hi ? 1 - Math.min(r, g, b) / hi : 0;
    y.push((299 * r + 587 * g + 114 * b) / 255000);
    sum += y.at(-1);
  }
  y.sort((a, b) => a - b);
  const n = y.length,
    span = y[Math.floor(0.95 * n)] - y[Math.floor(0.05 * n)];
  return {
    dynamicRangeCompression: {
      mode: "percentile",
      strength: 0.85,
      lowPercentile: 0.003,
      highPercentile: 0.999,
    },
    toneMapping: {
      mode: "scurve",
      strength: 0.9,
      shadowBoost: 0,
      highlightCompress: -0.5,
      midpoint: 0.5,
      exposure: clamp(0.275 - sum / (2 * n), -0.2, 0.4),
      contrast: span >= 0.8 ? 0.05 : 0.6 * (0.8 - span),
      saturation: 0.15 + Math.max(0, 0.2 - sat / (2 * n)),
    },
  };
}
// Control experiment. Express the chosen fractions as their barycentre
// in the library's error space, bypass its input adjustments, then use
// exactly the same calibrated palette, serpentine kernel and matching.
export async function mappedVendor(frame, method, fractions) {
  const rgb = Buffer.alloc(frame.rgb.length);
  const entries = hex.map((s) => Buffer.from(s, "hex"));
  for (let i = 0; i < rgb.length / 3; i++)
    for (let c = 0; c < 3; c++) {
      let value = 0;
      for (let k = 0; k < 6; k++) value += fractions[i * 6 + k] * entries[k][c];
      rgb[3 * i + c] = Math.round(value);
    }
  return vendor({ ...frame, rgb }, method, false);
}
export async function vendor(frame, method, adjust = true) {
  api ??= await load();
  const { rgb, width, height } = frame;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0, k = 0; p < data.length; p += 4) {
    data[p] = rgb[k++];
    data[p + 1] = rgb[k++];
    data[p + 2] = rgb[k++];
    data[p + 3] = 255;
  }
  let image = { data, width, height };
  const canvas = {
    width,
    height,
    getContext: () => ({
      getImageData: () => image,
      putImageData: (out) => {
        image = out;
      },
    }),
  };
  const opts =
    method === "auto"
      ? api.suggestProcessingOptions(image, palette).ditherOptions
      : {
          ...(adjust ? await ui(frame) : {}),
          serpentine: true,
          ditheringType: method === "blue" ? "blueNoise" : "errorDiffusion",
          errorDiffusionMatrix: vendorMethods[method],
        };
  await api.ditherImage(canvas, canvas, {
    ...opts,
    palette,
    processingEngine: "js",
  });
  const result = new Uint8Array(width * height);
  for (let j = 0; j < result.length; j++) {
    const p = j * 4,
      d = image.data,
      ink = index.get((d[p] << 16) | (d[p + 1] << 8) | d[p + 2]);
    if (ink === undefined) throw Error("vendor returned an unknown colour");
    result[j] = ink;
  }
  return result;
}
