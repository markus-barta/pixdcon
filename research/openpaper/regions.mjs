// Fixed native coordinates picked on source images, to separate actual faces
// and trees from the inexpensive pixel classifiers used on the general set.
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { sample, pathFor } from "./cases.mjs";
import { view, reflectance } from "./viewer.mjs";
import { de } from "./color.mjs";
import { reference } from "./photo.mjs";
import { methods } from "./render.mjs";

const locations = {
  portrait: {
    cheeks: [
      [467, 472, 50, 45],
      [656, 468, 49, 42],
    ],
    forehead: [[548, 303, 90, 50]],
  },
  elder: {
    cheeks: [
      [465, 432, 40, 36],
      [611, 438, 45, 38],
    ],
    forehead: [[533, 311, 75, 35]],
  },
  lake: { sky: [[50, 50, 385, 74]], foliage: [[801, 325, 330, 325]] },
};
const table = ["image,region,method,sigma0.8,sigma1.35,sigma2.4"];
for (const [name, regions] of Object.entries(locations)) {
  const ref = reference(await sample(name));
  for (const [region, boxes] of Object.entries(regions)) {
    for (const m of methods) {
      const dots = readFileSync(pathFor(name, m));
      const results = [];
      for (const sigma of [0.8, 1.35, 2.4]) {
        let sum = 0,
          count = 0;
        for (const [x, y, w, h] of boxes) {
          // Sufficient padding for both the panel and viewing convolutions.
          const pad = 40,
            tw = w + 2 * pad,
            th = h + 2 * pad;
          const at = (i) =>
            (Math.floor(i / tw) + y - pad) * 1200 + x - pad + (i % tw);
          const patch = Uint8Array.from(
            { length: tw * th },
            (_, i) => dots[at(i)],
          );
          const expected = view(
            ref.lab.map((v) =>
              Float32Array.from({ length: tw * th }, (_, i) => v[at(i)]),
            ),
            tw,
            1,
          );
          const actual = view(reflectance(patch, tw, sigma), tw, 1);
          for (let row = pad; row < h + pad; row += 2)
            for (let col = pad; col < w + pad; col += 2) {
              const i = row * tw + col;
              sum += de(
                expected.map((c) => c[i]),
                actual.map((c) => c[i]),
              );
              count++;
            }
        }
        results.push((sum / count).toFixed(3));
      }
      table.push([name, region, m, ...results].join(","));
    }
  }
}
writeFileSync(
  join(import.meta.dirname, "regions.csv"),
  table.join("\n") + "\n",
);
