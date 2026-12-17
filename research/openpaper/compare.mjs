import sharp from "sharp";
import { join } from "node:path";
import { readFileSync, mkdirSync } from "node:fs";
import { main, pathFor } from "./cases.mjs";
import { preview, W, H } from "./bmp.mjs";
import { reflectance, view, raster } from "./viewer.mjs";

// Native crops share a centre across methods. Wall simulations are reduced
// only after spatial integration. No resampling of individual ink dots.
export const centres = {
  portrait: [604, 485],
  elder: [605, 420],
  hands: [626, 775],
  lake: [642, 616],
  night: [758, 947],
  infant: [508, 546],
};
export const inspect = [
  "jjn",
  "sierra2",
  "swap",
  "feedback",
  "balance",
  "print",
];
const raw = { width: W, height: H, channels: 3 };
export const compare = join(import.meta.dirname, "compare");
if (import.meta.main)
  for (const name of main) {
    const [x, y] = centres[name];
    const dir = join(compare, name);
    mkdirSync(dir, { recursive: true });
    for (const method of inspect) {
      const dots = readFileSync(pathFor(name, method));
      const path = join(dir, method + "-");
      const native = sharp(preview(dots), { raw });
      await native
        .clone()
        .png()
        .toFile(path + "full.png");
      await native
        .extract({ left: x - 240, top: y - 240, width: 480, height: 480 })
        .png()
        .toFile(path + "crop.png");
      const lab = reflectance(dots, W);
      for (const [suffix, dist] of [
        ["40cm", 0.4],
        ["1m", 1],
        ["3m", 3],
      ]) {
        const image = raster(view(lab, W, dist), W, dist / 0.4);
        await sharp(image.data, { raw: image.raw })
          .png()
          .toFile(path + suffix + ".png");
      }
      console.log(name, method);
    }
  }
