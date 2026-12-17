import sharp from "sharp";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { rgb } from "./color.mjs";
import { catalog } from "./recipes.mjs";

// Three projections. The predicted points include all steps of 1/16
// coverage. The overlaid circles are observations, including the solids.
const measured = readFileSync(new URL("./patches.csv", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .slice(1, 52)
  .map((s) => s.split(",").slice(1).map(Number));
const clouds = catalog().map((r) => r.lab);
const charts = [
  {
    x: 1,
    y: 0,
    x0: -20,
    x1: 60,
    y0: 10,
    y1: 90,
    xLabel: "a*   green → red",
    yLabel: "L*",
  },
  {
    x: 2,
    y: 0,
    x0: -60,
    x1: 80,
    y0: 10,
    y1: 90,
    xLabel: "b*   blue → yellow",
    yLabel: "L*",
  },
  {
    x: 1,
    y: 2,
    x0: -20,
    x1: 60,
    y0: -60,
    y1: 80,
    xLabel: "a*   green → red",
    yLabel: "b*",
  },
];
const width = 1350,
  height = 448;
const img = Buffer.alloc(width * height * 3, 250);
let svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1350" height="448"><g font-family="Helvetica" font-size="17" fill="#303941">';
for (const [i, { x, y, x0, x1, y0, y1, xLabel, yLabel }] of charts.entries()) {
  const X = (v) => i * 450 + 64 + ((v - x0) * 358) / (x1 - x0);
  const Y = (v) => 52 + ((y1 - v) * 333) / (y1 - y0);
  for (const a of [x0, 0, x1]) {
    svg +=
      '<text x="' + X(a) + '" y="406" text-anchor="middle">' + a + "</text>";
    svg += '<path stroke="#9299a1" opacity=".52" d="M' + X(a) + ' 52v333"/>';
  }
  for (const b of [y0, (y1 + y0) / 2, y1]) {
    svg +=
      '<text x="' +
      (X(x0) - 11) +
      '" y="' +
      (Y(b) + 5) +
      '" text-anchor="end">' +
      b +
      "</text>";
    svg +=
      '<path stroke="#9299a1" opacity=".52" d="M' +
      X(x0) +
      " " +
      Y(b) +
      'h358"/>';
  }
  svg +=
    '<text x="' +
    X(x0) +
    '" y="34" font-weight="bold">' +
    yLabel +
    '</text><text x="' +
    X((x0 + x1) / 2) +
    '" y="434" text-anchor="middle">' +
    xLabel +
    "</text>";
  for (const lab of clouds) {
    const c = rgb(lab),
      cx = Math.round(X(lab[x])),
      cy = Math.round(Y(lab[y]));
    for (let dx = -2; dx <= 2; dx++)
      for (let dy = -2; dy <= 2; dy++)
        img.set(c, 3 * ((cy + dy) * width + cx + dx));
  }
  for (const [j, lab] of measured.entries()) {
    const s =
      ' cx="' +
      X(lab[x]) +
      '" cy="' +
      Y(lab[y]) +
      '" r="' +
      (j < 6 ? 10 : 5) +
      '"';
    svg +=
      "<circle" +
      s +
      ' stroke="white" stroke-width="4"/><circle' +
      s +
      ' stroke="#20252a" stroke-width="1.5" fill="rgb(' +
      rgb(lab).join(",") +
      ')"/>';
  }
}
svg += "</g></svg>";
await sharp(img, { raw: { width, height, channels: 3 } })
  .composite([{ input: Buffer.from(svg) }])
  .png()
  .toFile(join(import.meta.dirname, "gamut.png"));
