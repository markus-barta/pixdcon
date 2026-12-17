import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reference } from "./photo.mjs";
import { views, metrics, sensitivity, reflectance } from "./viewer.mjs";
import { cache, cases, pathFor, main, sample } from "./cases.mjs";
import { methods } from "./render.mjs";

const rows = [];
for (const name of Object.keys(cases)) {
  const ref = reference(await sample(name));
  const truth = views(ref.lab, ref.width);
  for (const method of methods) {
    const dots = readFileSync(pathFor(name, method));
    if (dots.length !== ref.width * ref.height || dots.some((k) => k >= 6))
      throw Error("bad plane");
    const seen = views(reflectance(dots, ref.width), ref.width);
    const result = {
      name,
      method,
      ...metrics(ref, truth, seen),
      ...sensitivity(ref.lab, dots, ref.width),
    };
    console.log(name, method, result.wall.toFixed(2), result.near.toFixed(2));
    rows.push(result);
  }
  writeFileSync(join(cache, "metrics.json"), JSON.stringify(rows));
}
const times = JSON.parse(readFileSync(join(cache, "times.json")));
for (const r of rows)
  r.cpu = times.find((t) => t.name === r.name && t.method === r.method).cpu;
const headers = Object.keys(rows[0]);
const csv = (list) =>
  [
    headers,
    ...list.map((row) =>
      headers.map((k) =>
        typeof row[k] === "number" ? row[k].toFixed(4) : row[k],
      ),
    ),
  ]
    .map((row) => row.join(","))
    .join("\n") + "\n";
const summary = [];
for (const group of ["photo", "stress"])
  for (const method of methods) {
    const subset = rows.filter(
      (r) =>
        r.method === method && main.includes(r.name) === (group === "photo"),
    );
    const row = { name: group, method };
    for (const k of headers.slice(2)) {
      const vals = subset.map((r) => r[k]).filter(Number.isFinite);
      row[k] = vals.length
        ? vals.reduce((s, v) => s + v, 0) / vals.length
        : null;
    }
    summary.push(row);
  }
for (const [file, data] of [
  ["scores", rows],
  ["summary", summary],
])
  writeFileSync(join(import.meta.dirname, file + ".csv"), csv(data));
