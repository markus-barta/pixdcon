// Measured facts only. paperlesspaper-docs 1c0dc71, public/panels/
// dke-13-3-inch/2026-11-10/measurements.json (rgb-check from accompanying CSV).
import { readFileSync } from "node:fs";
import { xyz, xyzLab, de, rgb } from "./color.mjs";

export const names = ["black", "white", "blue", "green", "red", "yellow"];
export const codes = [0, 6, 1, 2, 3, 5];
const observations = readFileSync(
  new URL("./patches.csv", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .slice(1)
  .map((row) => {
    const [id, ...lab] = row.split(",");
    return { id, lab: lab.map(Number) };
  });
export const inks = names.map(
  (name) => observations.find((p) => p.id === name).lab,
);
export const colors = inks.map(rgb);
const pairs = observations.slice(6, -1).map(({ id, lab }) => {
  const [first, second, percent] = id.split("-"),
    i = names.indexOf(first),
    j = names.indexOf(second);
  const p = Array(6).fill(0);
  p[i] = Number(percent) / 100;
  p[j] = 1 - p[i];
  return { id, lab, i, j, p };
});
const solids = inks.map(xyz);
export function yn(p, n) {
  return xyzLab(
    [0, 1, 2].map(
      (c) => p.reduce((s, w, i) => s + w * solids[i][c] ** (1 / n), 0) ** n,
    ),
  );
}
// XYZ power mixing at n=3 is linear interpolation in Lab here (all
// tristimuli above the CIELAB toe). Add endpoint-preserving pair residuals.
// Ridge is expressed as a fraction of a midtone sample. No ternary term.
export function fit(rows = pairs) {
  const coeff = Array.from({ length: 36 }, () => [0, 0, 0]);
  for (let i = 0; i < 6; i++)
    for (let j = 0; j < i; j++) {
      const v = coeff[6 * i + j];
      let norm = 0.12;
      for (const row of rows) {
        const x = row.p[i],
          y = row.p[j],
          weight = 4 * x * y;
        if (!weight) continue;
        for (let c = 0; c < 3; c++)
          v[c] += weight * (row.lab[c] - x * inks[i][c] - y * inks[j][c]);
        norm += weight * weight;
      }
      for (let c = 0; c < 3; c++) v[c] *= 4 / norm;
      coeff[6 * j + i] = v;
    }
  return coeff;
}
export const interaction = fit();
export function predict(p, coeff = interaction) {
  const lab = [0, 0, 0];
  for (let i = 0; i < 6; i++)
    if (p[i]) {
      for (let c = 0; c < 3; c++) lab[c] += inks[i][c] * p[i];
      for (let j = 0; j < i; j++)
        if (p[j]) {
          const v = coeff[6 * i + j],
            w = p[i] * p[j];
          for (let c = 0; c < 3; c++) lab[c] += w * v[c];
        }
    }
  return lab;
}
export function validate() {
  const stats = {};
  for (const [name, fn] of Object.entries({
    area: (row) => yn(row.p, 1),
    cube: (row) => yn(row.p, 3),
    leavePatch: (row) => predict(row.p, fit(pairs.filter((q) => q !== row))),
    leavePair: (row) =>
      predict(row.p, fit(pairs.filter((q) => q.i !== row.i || q.j !== row.j))),
  })) {
    const errors = pairs
      .map((row) => ({ id: row.id, e: de(fn(row), row.lab) }))
      .sort((a, b) => a.e - b.e);
    stats[name] = {
      mean: errors.reduce((s, x) => s + x.e, 0) / errors.length,
      median: errors[22].e,
      p95: errors[42].e,
      max: errors.at(-1),
    };
  }
  const check = [0, 0, 0.25, 0.5, 0.25, 0];
  stats.ternary = {
    predicted: predict(check),
    observed: observations.at(-1).lab,
    de: de(predict(check), observations.at(-1).lab),
  };
  return stats;
}
if (import.meta.main)
  console.log(JSON.stringify({ colors, ...validate() }, null, 2));
